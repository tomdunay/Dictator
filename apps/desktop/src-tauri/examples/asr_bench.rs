//! Dictation benchmark: plays recorded sentences through the real pipeline (pipeline.rs) in real
//! time, with background noise at a laptop-microphone level, and measures
//!   • accuracy: word error rate (WER) of the quick drafts and of the final text;
//!   • snappiness: how long after you stop talking the draft / final text appears, and how long
//!     after you start talking the first live words appear.
//!
//! cargo run --release --example asr_bench -- --corpus DIR --fast MODEL.bin [--accurate MODEL.bin]
//!     [--level 0.012] [--noise 0.004] [--gap 1.2] [--speed 1.0] [--no-glossary] [key=value …]
//! key=value tunes pipeline::Tuning, e.g. end_silence_ms=450 beam=1 partial_every_ms=200.
//! The corpus folder holds WAV files and refs.tsv (file, voice, reference text).

use dictator_lib::engine::{rms, Resampler, RATE};
use dictator_lib::pipeline::{self, Event, Models, Sink, Tuning};
use std::sync::atomic::AtomicBool;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use whisper_rs::{WhisperContext, WhisperContextParameters};

fn read_wav(path: &str) -> Vec<f32> {
    let b = std::fs::read(path).expect("wav");
    let (mut rate, mut channels, mut bits) = (16000u32, 1usize, 16u16);
    let mut i = 12;
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let len = u32::from_le_bytes(b[i + 4..i + 8].try_into().unwrap()) as usize;
        let body = &b[i + 8..(i + 8 + len).min(b.len())];
        if id == b"fmt " {
            channels = u16::from_le_bytes([body[2], body[3]]) as usize;
            rate = u32::from_le_bytes(body[4..8].try_into().unwrap());
            bits = u16::from_le_bytes([body[14], body[15]]);
        } else if id == b"data" {
            assert_eq!(bits, 16, "16-bit WAV expected");
            let mono: Vec<f32> = body
                .chunks(2 * channels)
                .filter(|f| f.len() == 2 * channels)
                .map(|f| (0..channels).map(|c| i16::from_le_bytes([f[2 * c], f[2 * c + 1]]) as f32 / 32768.0).sum::<f32>() / channels as f32)
                .collect();
            if rate as usize == RATE {
                return mono;
            }
            let mut out = Vec::new();
            Resampler::new(rate).push(&mono, &mut out);
            return out;
        }
        i += 8 + len + (len & 1);
    }
    panic!("no data chunk in {path}");
}

/// Trims leading/trailing near-silence so sentence boundaries are where speech really is.
fn trim(x: &[f32]) -> &[f32] {
    let loud = |v: &f32| v.abs() > 0.01;
    let a = x.iter().position(loud).unwrap_or(0);
    let b = x.iter().rposition(loud).map(|p| p + 1).unwrap_or(x.len());
    &x[a.min(b)..b]
}

fn number_words(n: usize) -> String {
    const ONES: [&str; 20] = [
        "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
        "seventeen", "eighteen", "nineteen",
    ];
    const TENS: [&str; 10] = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
    match n {
        0..=19 => ONES[n].into(),
        20..=99 if n % 10 == 0 => TENS[n / 10].into(),
        20..=99 => format!("{} {}", TENS[n / 10], ONES[n % 10]),
        _ => n.to_string(),
    }
}

fn ordinal_words(n: usize) -> String {
    let w = number_words(n);
    let (head, last) = match w.rsplit_once(' ') {
        Some((h, l)) => (format!("{h} "), l.to_string()),
        None => (String::new(), w.clone()),
    };
    let last = match last.as_str() {
        "one" => "first".into(),
        "two" => "second".into(),
        "three" => "third".into(),
        "five" => "fifth".into(),
        "eight" => "eighth".into(),
        "nine" => "ninth".into(),
        "twelve" => "twelfth".into(),
        l if l.ends_with('y') => format!("{}ieth", &l[..l.len() - 1]),
        l => format!("{l}th"),
    };
    format!("{head}{last}")
}

/// Lower-case words without punctuation; digits, times, percentages and ordinals become words,
/// so "12%" and "twelve percent" count as the same.
fn normalise(t: &str) -> Vec<String> {
    let lower = t.to_lowercase().replace("dr.", "doctor").replace('%', " percent").replace(['-', '—', '/'], " ");
    let mut out = Vec::new();
    for raw in lower.split_whitespace() {
        let w = raw.trim_matches(|c: char| !c.is_alphanumeric());
        if w.is_empty() {
            continue;
        }
        if let Some((h, m)) = w.split_once(['.', ':']) {
            if let (Ok(h), Ok(m)) = (h.parse::<usize>(), m.parse::<usize>()) {
                out.extend(number_words(h).split(' ').map(String::from));
                if m > 0 {
                    out.extend(number_words(m).split(' ').map(String::from));
                }
                continue;
            }
        }
        let digits: String = w.chars().take_while(|c| c.is_ascii_digit()).collect();
        let rest = &w[digits.len()..];
        let words = if !digits.is_empty() && matches!(rest, "st" | "nd" | "rd" | "th") {
            ordinal_words(digits.parse().unwrap())
        } else if !digits.is_empty() && rest.is_empty() {
            number_words(digits.parse().unwrap())
        } else {
            w.chars().filter(|c| c.is_alphanumeric() || *c == '\'').collect()
        };
        out.extend(words.split(' ').filter(|x| !x.is_empty()).map(String::from));
    }
    out
}

/// Word-level edit distance.
fn edits(r: &[String], h: &[String]) -> usize {
    let mut prev: Vec<usize> = (0..=h.len()).collect();
    for i in 1..=r.len() {
        let mut cur = vec![i; h.len() + 1];
        for j in 1..=h.len() {
            cur[j] = (prev[j] + 1).min(cur[j - 1] + 1).min(prev[j - 1] + usize::from(r[i - 1] != h[j - 1]));
        }
        prev = cur;
    }
    prev[h.len()]
}

fn pct(v: &mut [f64], p: f64) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[((v.len() - 1) as f64 * p).round() as usize]
}

fn set_tuning(t: &mut Tuning, key: &str, val: &str) {
    let f: f32 = val.parse().unwrap_or_else(|_| panic!("bad value for {key}"));
    let ms = |v: f32| (v as usize) * RATE / 1000;
    match key {
        "end_silence_ms" => t.seg.end_silence_ms = f as u32,
        "pre_roll_ms" => t.seg.pre_roll = ms(f),
        "start_needed" => t.seg.start_needed = f as usize,
        "threshold_mult" => t.seg.threshold_mult = f,
        "threshold_floor" => t.seg.threshold_floor = f,
        "hangover" => t.seg.hangover = f,
        "partial_every_ms" => t.partial_every = ms(f),
        "pause_preview_ms" => t.pause_preview_ms = f as u32,
        "first_preview_ms" => t.first_preview = ms(f),
        "fast_threads" => t.fast_threads = Some(f as i32),
        "accurate_threads" => t.accurate_threads = Some(f as i32),
        "beam" => t.beam = f as i32,
        "fast_margin" => t.fast_margin = f as i32,
        "margin" => t.margin = f as i32,
        "trust_draft" => t.trust_draft = f,
        "draft_beam" => t.draft_beam = f as i32,
        "min_ctx" => t.min_ctx = f as i32,
        "loop_guard" => t.fast_loop_guard = f > 0.0,
        "no_speech_drop" => t.no_speech_drop = f,
        "min_voiced" => t.seg.min_voiced = f as usize,
        _ => panic!("unknown setting {key}"),
    }
}

fn load(path: &str, flash: bool) -> Arc<WhisperContext> {
    let mut p = WhisperContextParameters::default();
    p.flash_attn(flash);
    Arc::new(WhisperContext::new_with_params(path, p).expect("model"))
}

#[test]
fn normalises_numbers() {
    assert_eq!(normalise("by 3.30, 12% on the 14th — 4 days"), normalise("by three thirty twelve percent on the fourteenth four days"));
    assert_eq!(normalise("the 21st"), vec!["the", "twenty", "first"]);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let get = |k: &str| args.iter().position(|a| a == k).map(|i| args[i + 1].clone());
    let corpus = get("--corpus").expect("--corpus");
    let fast_path = get("--fast").expect("--fast");
    let accurate_path = get("--accurate");
    let level: f32 = get("--level").map(|v| v.parse().unwrap()).unwrap_or(0.012);
    let noise: f32 = get("--noise").map(|v| v.parse().unwrap()).unwrap_or(0.004);
    let gap: f32 = get("--gap").map(|v| v.parse().unwrap()).unwrap_or(1.2);
    let speed: f32 = get("--speed").map(|v| v.parse().unwrap()).unwrap_or(1.0);
    let label = get("--label").unwrap_or_default();
    let limit: usize = get("--limit").map(|v| v.parse().unwrap()).unwrap_or(usize::MAX);
    let mut tuning = Tuning::default();
    for a in args.iter().filter(|a| a.contains('=') && !a.starts_with("--")) {
        let (k, v) = a.split_once('=').unwrap();
        set_tuning(&mut tuning, k, v);
    }

    // ---- Build the session audio: speech at a laptop-mic level, gaps, and room noise. ----
    let refs = std::fs::read_to_string(format!("{corpus}/refs.tsv")).expect("refs.tsv");
    let mut audio: Vec<f32> = vec![0.0; RATE];
    let mut spans: Vec<(usize, usize, String)> = Vec::new();
    for line in refs.lines().filter(|l| !l.trim().is_empty()).take(limit) {
        let mut parts = line.splitn(3, '\t');
        let (file, _voice, text) = (parts.next().unwrap(), parts.next().unwrap(), parts.next().unwrap().trim_start_matches('\u{feff}'));
        let wav = read_wav(&format!("{corpus}/{}", file.trim_start_matches('\u{feff}')));
        let speech = trim(&wav);
        let voiced: Vec<f32> = speech.iter().copied().filter(|v| v.abs() > 0.01).collect();
        let g = level / rms(&voiced).max(1e-6);
        let start = audio.len();
        audio.extend(speech.iter().map(|v| v * g));
        spans.push((start, audio.len(), text.to_string()));
        audio.extend(std::iter::repeat_n(0.0, (gap * RATE as f32) as usize));
    }
    audio.extend(std::iter::repeat_n(0.0, RATE * 2));
    // Room noise: hiss + low rumble + mains hum, scaled to `noise` RMS overall.
    let mut seed: u32 = 12345;
    let mut brown = 0f32;
    let mut n: Vec<f32> = (0..audio.len())
        .map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let white = (seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0;
            brown = (brown * 0.995 + white * 0.05).clamp(-1.0, 1.0);
            let t = i as f32 / RATE as f32;
            let hum = (t * 2.0 * std::f32::consts::PI * 50.0).sin() + 0.5 * (t * 2.0 * std::f32::consts::PI * 100.0).sin();
            white * 0.6 + brown * 2.0 + hum * 0.15
        })
        .collect();
    let nr = rms(&n);
    n.iter_mut().for_each(|v| *v *= noise / nr);
    audio.iter_mut().zip(&n).for_each(|(a, b)| *a += b);

    // ---- Run the pipeline in real time. ----
    let flash = args.iter().any(|a| a == "--flash-attn");
    let fast = load(&fast_path, flash);
    let models = match &accurate_path {
        Some(p) => Models { main: load(p, flash), preview: Some(fast), main_is_small: false },
        None => Models { main: fast, preview: None, main_is_small: true },
    };
    let two_lane = accurate_path.is_some();
    let glossary = if args.iter().any(|a| a == "--no-glossary") { String::new() } else { "Siobhan, Anneliese, Okonkwo, Tallinn, Kubernetes.".to_string() };
    let context = Arc::new(Mutex::new(glossary));
    let log: Arc<Mutex<Vec<(f64, Event)>>> = Arc::new(Mutex::new(Vec::new()));
    let t0 = Arc::new(Mutex::new(Instant::now()));
    let (l2, t2) = (log.clone(), t0.clone());
    let sink: Sink = Arc::new(move |e: Event| {
        if matches!(e, Event::Level(_)) {
            return;
        }
        // Times are in "audio seconds" so --speed does not distort them.
        let t = t2.lock().unwrap().elapsed().as_secs_f64() * speed as f64;
        l2.lock().unwrap().push((t, e));
    });
    let (tx, rx) = mpsc::channel::<Vec<f32>>();
    let stop = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::channel();
    let feeder_audio = audio.clone();
    let t_feed = t0.clone();
    std::thread::spawn(move || {
        ready_rx.recv().unwrap();
        let chunk = RATE / 100; // 10 ms, like a WASAPI buffer
        let start = Instant::now();
        *t_feed.lock().unwrap() = start;
        for (k, c) in feeder_audio.chunks(chunk).enumerate() {
            let due = start + Duration::from_secs_f64(((k + 1) * chunk) as f64 / RATE as f64 / speed as f64);
            if let Some(wait) = due.checked_duration_since(Instant::now()) {
                std::thread::sleep(wait);
            }
            if tx.send(c.to_vec()).is_err() {
                return;
            }
        }
    });
    let wall = Instant::now();
    pipeline::run(models, "en", tuning.clone(), RATE as u32, rx, None, stop, sink, context, move |r| {
        r.expect("pipeline");
        ready_tx.send(()).unwrap();
    });
    let wall = wall.elapsed().as_secs_f64();

    // ---- Score. ----
    let log = log.lock().unwrap().clone();
    let end_s: Vec<f64> = spans.iter().map(|s| s.1 as f64 / RATE as f64).collect();
    let start_s: Vec<f64> = spans.iter().map(|s| s.0 as f64 / RATE as f64).collect();
    let sentence_at = |t: f64| end_s.iter().rposition(|e| *e <= t + 1e-6);
    let mut drafts: Vec<(f64, u64, String)> = Vec::new();
    let mut finals: Vec<(f64, u64, String)> = Vec::new();
    let mut partials: Vec<(f64, String)> = Vec::new();
    for (t, e) in &log {
        match e {
            Event::Final { id, text, draft: true } => drafts.push((*t, *id, text.clone())),
            Event::Final { id, text, draft: false } => finals.push((*t, *id, text.clone())),
            Event::Partial(p) if !p.is_empty() => partials.push((*t, p.clone())),
            _ => {}
        }
    }
    if !two_lane {
        drafts = finals.clone();
    }
    let reference: Vec<String> = spans.iter().flat_map(|s| normalise(&s.2)).collect();
    let words = |v: &[(f64, u64, String)]| -> Vec<String> { v.iter().flat_map(|d| normalise(&d.2)).collect() };
    let wer = |h: &[String]| edits(&reference, h) as f64 / reference.len() as f64 * 100.0;
    let wer_draft = wer(&words(&drafts));
    let wer_final = wer(&words(&finals));

    // Latency: first text for each sentence after it ends; final matched by id.
    let mut draft_lat = Vec::new();
    let mut final_lat = Vec::new();
    let mut id_sentence = std::collections::HashMap::new();
    for (t, id, _) in &drafts {
        if let Some(s) = sentence_at(*t) {
            id_sentence.entry(*id).or_insert(s);
        }
    }
    for (i, e) in end_s.iter().enumerate() {
        let next = end_s.get(i + 1).copied().unwrap_or(f64::MAX);
        if let Some((t, _, _)) = drafts.iter().find(|d| d.0 > *e && d.0 <= next) {
            draft_lat.push(t - e);
        }
    }
    for (t, id, _) in &finals {
        if let Some(s) = id_sentence.get(id) {
            final_lat.push(t - end_s[*s]);
        }
    }
    // Finals that simply confirmed a confident draft (the accurate model was skipped).
    let trusted = finals.iter().filter(|(t, id, text)| drafts.iter().any(|d| d.1 == *id && &d.2 == text && t - d.0 < 0.15)).count();
    let mut first_words = Vec::new();
    for (i, s) in start_s.iter().enumerate() {
        if let Some((t, _)) = partials.iter().find(|p| p.0 > *s && p.0 < end_s[i] + 1.0) {
            first_words.push(t - s);
        }
    }
    // Per-sentence comparison, to see what goes wrong.
    let mut per: Vec<(usize, String, String)> = Vec::new();
    for (i, s) in spans.iter().enumerate() {
        let got: Vec<&str> = finals.iter().filter(|f| id_sentence.get(&f.1) == Some(&i)).map(|f| f.2.as_str()).collect();
        let r = normalise(&s.2);
        let h = normalise(&got.join(" "));
        per.push((edits(&r, &h), s.2.clone(), got.join(" | ")));
    }
    per.sort_by(|a, b| b.0.cmp(&a.0));
    println!("--- worst sentences ---");
    for (e, r, h) in per.iter().take(6).filter(|p| p.0 > 0) {
        println!("{e} errs | REF {r}\n        | GOT {h}");
    }
    println!(
        "RESULT {label}: WER final {:.1}% draft {:.1}% | draft latency median {:.2}s p90 {:.2}s | final latency median {:.2}s p90 {:.2}s | first words {:.2}s | partials {} | sentences {}/{} | trusted {} | wall {:.0}s",
        wer_final,
        wer_draft,
        pct(&mut draft_lat.clone(), 0.5),
        pct(&mut draft_lat, 0.9),
        pct(&mut final_lat.clone(), 0.5),
        pct(&mut final_lat, 0.9),
        pct(&mut first_words, 0.5),
        partials.len(),
        drafts.len(),
        spans.len(),
        trusted,
        wall
    );
}
