//! Platform-independent dictation core: resampling, speech detection and Whisper calls.
//! Kept free of Tauri and audio-device code so it can be tested with recorded audio
//! (see `examples/dictation_sim.rs`).

use std::collections::VecDeque;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperState};

pub const RATE: usize = 16_000;
const FRAME: usize = RATE / 50; // 20 ms
/// Audio kept from before speech is detected: soft openings ("s", "f", "h") are often below the
/// detection level, and losing them makes Whisper drop or garble the first words.
const PRE_ROLL: usize = RATE; // 1 s: soft first words start well before they are loud enough to detect
const START_WINDOW: usize = 8; // frames considered when deciding speech has started…
const START_NEEDED: usize = 3; // …of which this many must be loud (60 ms of voice)
/// How long a pause ends a sentence. Short, so text lands quickly; a longer thinking pause
/// just splits the sentence in two, which the formatting rules join up again.
pub const END_SILENCE_MS: u32 = 550;
const MIN_VOICED_FRAMES: usize = 6; // 120 ms: shorter blips (clicks, bumps) are ignored; "No." still counts
const MAX_UTTERANCE: usize = RATE * 20;

/// Linear resampler + downmixer from the device rate to 16 kHz mono.
pub struct Resampler {
    ratio: f64,
    pos: f64,
    prev: f32,
}

impl Resampler {
    pub fn new(in_rate: u32) -> Self {
        Self { ratio: in_rate as f64 / RATE as f64, pos: 0.0, prev: 0.0 }
    }
    pub fn push(&mut self, mono: &[f32], out: &mut Vec<f32>) {
        if mono.is_empty() {
            return;
        }
        // `pos` is the read position relative to the start of `mono` (negative: between prev and mono[0]).
        while self.pos < mono.len() as f64 - 1.0 {
            let i = self.pos.floor();
            let frac = (self.pos - i) as f32;
            let (a, b) = if i < 0.0 { (self.prev, mono[0]) } else { (mono[i as usize], mono[i as usize + 1]) };
            out.push(a + (b - a) * frac);
            self.pos += self.ratio;
        }
        self.pos -= mono.len() as f64;
        self.prev = *mono.last().unwrap();
    }
}

pub fn rms(x: &[f32]) -> f32 {
    if x.is_empty() {
        return 0.0;
    }
    (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt()
}

/// Maps loudness to a 0..1 meter on a decibel scale (−60 dB → 0, −20 dB → 1),
/// so quiet laptop microphones still move the meter visibly.
pub fn meter(level: f32) -> f32 {
    let db = 20.0 * level.max(1e-6).log10();
    ((db + 60.0) / 40.0).clamp(0.0, 1.0)
}

/// Speech-detection settings (tuned with examples/asr_bench.rs).
#[derive(Clone, Debug)]
pub struct SegConfig {
    /// Pause that ends a sentence.
    pub end_silence_ms: u32,
    /// Audio kept from before speech was detected, in samples.
    pub pre_roll: usize,
    /// Loud frames (of the last 8) needed to start.
    pub start_needed: usize,
    /// Speech must be this many times louder than the room noise…
    pub threshold_mult: f32,
    /// …and at least this loud.
    pub threshold_floor: f32,
    /// Once talking, this fraction of the threshold still counts as speech.
    pub hangover: f32,
    /// Utterances with fewer loud frames (20 ms each) are treated as clicks and bumps.
    pub min_voiced: usize,
}

impl Default for SegConfig {
    fn default() -> Self {
        Self { end_silence_ms: END_SILENCE_MS, pre_roll: PRE_ROLL, start_needed: START_NEEDED, threshold_mult: 1.6, threshold_floor: 0.0025, hangover: 0.8, min_voiced: MIN_VOICED_FRAMES }
    }
}

pub enum SegEvent {
    Start,
    End(Vec<f32>),
}

/// Voice-activity detection relative to the room's own background noise, so it works with
/// quiet built-in microphones as well as loud headsets.
pub struct Segmenter {
    pending: Vec<f32>,
    pre: Vec<f32>,
    utt: Vec<f32>,
    recent: VecDeque<bool>,
    noise: f32,
    calibrated_frames: usize,
    speaking: bool,
    silence_ms: u32,
    voiced: usize,
    voiced_until: usize,
    pub last_level: f32,
    pub cfg: SegConfig,
    /// Speech-band filter for measuring loudness (state of a 2nd-order high-pass).
    hp: [f32; 4],
    /// Quietest recent frame level while talking (the room noise between words).
    floor_in_speech: f32,
}

/// 2nd-order high-pass at 150 Hz (RBJ biquad): mains hum, desk thumps and fan rumble sit below
/// speech, and must not count as talking.
const HP_B: [f32; 3] = [0.959_203_15, -1.918_406_3, 0.959_203_15];
const HP_A: [f32; 2] = [-1.916_741_2, 0.920_071_4];

impl Default for Segmenter {
    fn default() -> Self {
        Self::new()
    }
}

impl Segmenter {
    pub fn new() -> Self {
        Self::with_config(SegConfig::default())
    }

    pub fn with_config(cfg: SegConfig) -> Self {
        Self {
            cfg,
            pending: Vec::new(),
            pre: Vec::new(),
            utt: Vec::new(),
            recent: VecDeque::with_capacity(START_WINDOW),
            noise: 0.002,
            calibrated_frames: 0,
            speaking: false,
            silence_ms: 0,
            voiced: 0,
            voiced_until: 0,
            last_level: 0.0,
            hp: [0.0; 4],
            floor_in_speech: f32::MAX,
        }
    }

    pub fn noise_floor(&self) -> f32 {
        self.noise
    }

    pub fn threshold(&self) -> f32 {
        (self.noise * self.cfg.threshold_mult).max(self.noise + 0.0015).max(self.cfg.threshold_floor)
    }

    pub fn speaking(&self) -> bool {
        self.speaking
    }

    /// How long the current pause has lasted.
    pub fn silence_ms(&self) -> u32 {
        self.silence_ms
    }

    /// Length of the current utterance up to the last frame that had speech in it.
    pub fn voiced_until(&self) -> usize {
        self.voiced_until
    }

    /// The utterance captured so far (for live previews).
    pub fn current(&self) -> &[f32] {
        &self.utt
    }

    pub fn push(&mut self, samples: &[f32], out: &mut Vec<SegEvent>) {
        self.pending.extend_from_slice(samples);
        let mut off = 0;
        while self.pending.len() - off >= FRAME {
            let frame: Vec<f32> = self.pending[off..off + FRAME].to_vec();
            off += FRAME;
            self.frame(&frame, out);
        }
        self.pending.drain(..off);
    }

    /// Ends the current utterance now (used when dictation is stopped).
    pub fn flush(&mut self) -> Option<Vec<f32>> {
        if self.speaking && self.voiced >= self.cfg.min_voiced {
            self.speaking = false;
            return Some(std::mem::take(&mut self.utt));
        }
        None
    }

    /// Loudness of a frame in the speech band.
    fn speech_level(&mut self, frame: &[f32]) -> f32 {
        let [mut x1, mut x2, mut y1, mut y2] = self.hp;
        let mut sum = 0f32;
        for &x in frame {
            let y = HP_B[0] * x + HP_B[1] * x1 + HP_B[2] * x2 - HP_A[0] * y1 - HP_A[1] * y2;
            x2 = x1;
            x1 = x;
            y2 = y1;
            y1 = y;
            sum += y * y;
        }
        self.hp = [x1, x2, y1, y2];
        (sum / frame.len().max(1) as f32).sqrt()
    }

    fn frame(&mut self, frame: &[f32], out: &mut Vec<SegEvent>) {
        let level = self.speech_level(frame);
        self.last_level = level;
        let th = self.threshold();
        let loud = level > th;
        if self.recent.len() == START_WINDOW {
            self.recent.pop_front();
        }
        self.recent.push_back(loud);

        if !self.speaking {
            // Learn the background noise: fast to go down, slow to go up.
            if self.calibrated_frames < 15 {
                // First 300 ms: average the room level (devices often start with exact zeros).
                self.calibrated_frames += 1;
                let n = self.calibrated_frames as f32;
                self.noise = if n == 1.0 { level } else { self.noise + (level - self.noise) / n };
            } else if level < self.noise {
                self.noise = self.noise * 0.8 + level * 0.2;
            } else {
                self.noise = self.noise * 0.995 + level.min(self.noise * 4.0) * 0.005;
            }
            self.noise = self.noise.max(0.0002);

            self.pre.extend_from_slice(frame);
            if self.pre.len() > self.cfg.pre_roll {
                let cut = self.pre.len() - self.cfg.pre_roll;
                self.pre.drain(..cut);
            }
            if self.recent.iter().filter(|x| **x).count() >= self.cfg.start_needed {
                self.speaking = true;
                self.floor_in_speech = f32::MAX;
                self.silence_ms = 0;
                self.voiced = self.cfg.start_needed;
                self.utt.clear();
                self.utt.extend_from_slice(&self.pre);
                self.pre.clear();
                self.voiced_until = self.utt.len();
                out.push(SegEvent::Start);
            }
            return;
        }

        self.utt.extend_from_slice(frame);
        // The room may be louder than first thought (a fan came on): the quietest moments
        // between words show its real level. Without this, a wrong estimate never recovers
        // and sentences never end.
        self.floor_in_speech = self.floor_in_speech.min(level);
        if self.utt.len() % (RATE * 2) < FRAME && self.utt.len() > RATE * 2 {
            if self.floor_in_speech > self.noise * 1.3 {
                self.noise = self.noise * 0.5 + self.floor_in_speech * 0.5;
            }
            self.floor_in_speech = f32::MAX;
        }
        // Hysteresis: once talking, a slightly lower level still counts as speech.
        if level > th * self.cfg.hangover {
            self.silence_ms = 0;
            self.voiced += 1;
            self.voiced_until = self.utt.len();
        } else {
            self.silence_ms += 20;
        }
        if self.silence_ms >= self.cfg.end_silence_ms || self.utt.len() >= MAX_UTTERANCE {
            self.speaking = false;
            self.recent.clear();
            let utt = std::mem::take(&mut self.utt);
            if self.voiced >= self.cfg.min_voiced {
                out.push(SegEvent::End(utt));
            } else {
                out.push(SegEvent::End(Vec::new()));
            }
        }
    }
}

/// Threads for Whisper: all physical cores (up to 8), or DICTATOR_THREADS for testing.
pub fn default_threads() -> i32 {
    std::env::var("DICTATOR_THREADS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or_else(|| std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8) as i32)
}

/// Runs Whisper on utterances. `fast` is for live previews: it limits the encoder to the
/// audio's real length, which is several times quicker for short clips.
pub struct Transcriber {
    state: WhisperState,
    threads: i32,
    language: String,
    /// Beam search width for the accurate pass (None: greedy decoding).
    pub beam: Option<i32>,
    /// Text that primes Whisper: custom words and the document text before the cursor.
    pub context: String,
    /// Extra encoder positions (50 per second) beyond the clip length: previews / sentences.
    pub fast_margin: i32,
    pub margin: i32,
    /// How sure Whisper was of its least certain word in the last transcription (0..1).
    pub confidence: f32,
    /// Smallest encoder window (50 per second); very short windows make Whisper loop.
    pub min_ctx: i32,
    /// Let quick passes retry when the output repeats itself (Whisper's own loop detector).
    pub fast_loop_guard: bool,
    /// Segments Whisper thinks are this likely to be silence are dropped.
    pub no_speech_drop: f32,
}

impl Transcriber {
    pub fn new(ctx: &WhisperContext, language: &str) -> Result<Self, String> {
        Self::with_threads(ctx, language, None)
    }

    pub fn with_threads(ctx: &WhisperContext, language: &str, threads: Option<i32>) -> Result<Self, String> {
        let state = ctx.create_state().map_err(|e| format!("Speech engine error: {e}"))?;
        let threads = match threads {
            Some(t) => t.max(1),
            None => default_threads(),
        };
        Ok(Self { state, threads, language: language.to_string(), beam: None, context: String::new(), fast_margin: 64, margin: 192, confidence: 0.0, min_ctx: 256, fast_loop_guard: true, no_speech_drop: 0.7 })
    }

    /// Remember recent text so Whisper keeps names and style consistent across utterances.

    pub fn transcribe(&mut self, samples: &[f32], fast: bool) -> String {
        let strategy = match (fast, self.beam) {
            (false, Some(b)) if b > 1 => SamplingStrategy::BeamSearch { beam_size: b, patience: -1.0 },
            _ => SamplingStrategy::Greedy { best_of: 1 },
        };
        let mut p = FullParams::new(strategy);
        p.set_n_threads(self.threads);
        p.set_translate(false);
        if self.language == "auto" {
            p.set_language(None);
        } else {
            p.set_language(Some(self.language.as_str()));
        }
        p.set_no_context(true);
        p.set_no_timestamps(true);
        p.set_suppress_blank(true);
        p.set_suppress_nst(true);
        p.set_print_special(false);
        p.set_print_progress(false);
        p.set_print_realtime(false);
        p.set_print_timestamps(false);
        // Whisper always encodes a 30 s window (1500 positions, 50 per second) unless told otherwise.
        // Limiting it to the clip's real length (plus a margin) is roughly 10× faster for a sentence.
        let secs = samples.len().max(RATE + RATE / 10) as f32 / RATE as f32;
        // Previews: tight window, no retries. Accurate pass: more margin, and Whisper may retry
        // a passage it is unsure of (temperature fallback), which fixes most garbled phrases.
        let margin = if fast { self.fast_margin } else { self.margin };
        p.set_audio_ctx(((secs * 50.0) as i32 + margin).clamp(self.min_ctx.min(1500), 1500));
        if fast {
            if self.fast_loop_guard {
                // Retry only when the text repeats itself (low entropy), not merely when Whisper
                // is unsure: a loop costs one retry, normal speech costs nothing extra.
                p.set_temperature_inc(0.2);
                p.set_logprob_thold(-100.0);
            } else {
                p.set_temperature_inc(0.0);
            }
        }
        // Only a word list primes Whisper. Feeding it recently typed sentences made it copy them
        // into new transcriptions, sometimes over and over.
        if !self.context.trim().is_empty() {
            p.set_initial_prompt(&self.context);
        }
        // People say at most ~4 words (~6 tokens) a second; anything far beyond that is the
        // decoder looping, so stop it.
        p.set_max_tokens((secs * 6.0) as i32 + 10);
        let buf = prepare(samples);
        self.confidence = 0.0;
        if self.state.full(p, &buf).is_err() {
            return String::new();
        }
        let mut text = String::new();
        let mut lowest = 1f32;
        for i in 0..self.state.full_n_segments() {
            if let Some(seg) = self.state.get_segment(i) {
                if seg.no_speech_probability() > self.no_speech_drop {
                    continue;
                }
                if let Ok(t) = seg.to_str_lossy() {
                    text.push_str(&t);
                }
                for k in 0..seg.n_tokens() {
                    if let Some(tok) = seg.get_token(k) {
                        let word = tok.to_str_lossy().map(|w| !w.starts_with("[_") && !w.starts_with("<|") && w.chars().any(|c| c.is_alphanumeric())).unwrap_or(false);
                        if word {
                            lowest = lowest.min(tok.token_probability());
                        }
                    }
                }
            }
        }
        let text = clean(&text);
        if !text.is_empty() {
            self.confidence = lowest;
        }
        text
    }
}

/// Normalizes loudness (quiet microphones get boosted) and pads to the 1 s Whisper minimum.
pub fn prepare(samples: &[f32]) -> Vec<f32> {
    let filtered = high_pass(samples);
    let level = rms(&filtered);
    let gain = if level > 0.0 { (0.08 / level).clamp(1.0, 25.0) } else { 1.0 };
    let mut buf: Vec<f32> = filtered.iter().map(|v| (v * gain).clamp(-1.0, 1.0)).collect();
    let min = RATE + RATE / 10;
    if buf.len() < min {
        buf.resize(min, 0.0);
    }
    buf
}

/// Removes DC offset and rumble below ~80 Hz (fans, desk bumps, mains hum), which carry no
/// speech but would otherwise count towards the loudness used for normalisation.
pub fn high_pass(x: &[f32]) -> Vec<f32> {
    let rc = 1.0 / (2.0 * std::f32::consts::PI * 80.0);
    let dt = 1.0 / RATE as f32;
    let a = rc / (rc + dt);
    let mut out = Vec::with_capacity(x.len());
    let (mut prev_x, mut prev_y) = (x.first().copied().unwrap_or(0.0), 0.0f32);
    for &v in x {
        let y = a * (prev_y + v - prev_x);
        out.push(y);
        prev_x = v;
        prev_y = y;
    }
    out
}

pub fn tail(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.trim().chars().collect();
    chars[chars.len().saturating_sub(n)..].iter().collect()
}

/// Removes Whisper's non-speech markers and common silence hallucinations.
pub fn clean(t: &str) -> String {
    let mut out = String::with_capacity(t.len());
    let mut depth = 0;
    let mut starred = false;
    for c in t.chars() {
        match c {
            '*' => starred = !starred,
            '[' | '(' => depth += 1,
            ']' | ')' if depth > 0 => depth -= 1,
            _ if depth == 0 && !starred => out.push(c),
            _ => {}
        }
    }
    let s = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let lower = s.to_lowercase();
    // Only phrases Whisper invents on near-silence; a real "Thank you." is kept.
    const HALLUCINATIONS: &[&str] = &["thanks for watching!", "thank you for watching.", "thanks for watching.", "you", ".", "bye.", "subtitles by the amara.org community"];
    if HALLUCINATIONS.contains(&lower.as_str()) {
        return String::new();
    }
    drop_fragment(&single_reply(&trim_loop(&drop_repeats(&collapse_runs(&s)))))
}

/// A short reply said twice ("Right. Right.", "Got it. Got it.") is one reply that Whisper
/// doubled: when the whole text is one phrase of up to 3 words repeated, keep one copy.
fn single_reply(s: &str) -> String {
    let tokens: Vec<&str> = s.split_whitespace().collect();
    let key: Vec<String> = tokens.iter().map(|t| t.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()).collect();
    let n = tokens.len();
    for len in 1..=3 {
        if n >= 2 * len && n % len == 0 && n / len <= 3 && (len..n).all(|i| key[i] == key[i % len]) {
            return tokens[n - len..].join(" ");
        }
    }
    s.to_string()
}

/// Drops a cut-off copy of the previous word at the very end ("Agreed. Ag").
fn drop_fragment(s: &str) -> String {
    let tokens: Vec<&str> = s.split_whitespace().collect();
    if let [.., prev, last] = tokens.as_slice() {
        let k = |t: &str| t.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect::<String>();
        let (p, l) = (k(prev), k(last));
        if prev.ends_with(['.', '!', '?']) && !l.is_empty() && l.len() < p.len() && p.starts_with(&l) && !last.ends_with(['.', '!', '?']) {
            return tokens[..tokens.len() - 1].join(" ");
        }
    }
    s.to_string()
}

/// Collapses a word or short phrase said 4+ times in a row ("Monday Monday Monday Monday …",
/// "Okay. Okay. Okay. Okay.") to one copy; Whisper produces these when it gets stuck. A phrase
/// of 2+ words repeated 3 times is collapsed too. Shorter repeats ("no, no, no") are kept.
fn collapse_runs(s: &str) -> String {
    let tokens: Vec<&str> = s.split_whitespace().collect();
    let key: Vec<String> = tokens.iter().map(|t| t.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()).collect();
    let mut out_owned: Vec<String> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let mut skipped = false;
        for len in 1..=4 {
            if i + len > tokens.len() || key[i..i + len].iter().any(|k| k.is_empty()) {
                break;
            }
            let mut copies = 1;
            while i + (copies + 1) * len <= tokens.len() && key[i + copies * len..i + (copies + 1) * len] == key[i..i + len] {
                copies += 1;
            }
            if copies >= 4 || (len >= 2 && copies >= 3) {
                // Keep the first copy, with the closing punctuation of the last one if needed.
                let mut kept: Vec<String> = tokens[i..i + len].iter().map(|t| t.to_string()).collect();
                let end = tokens[i + copies * len - 1].chars().last().filter(|c| matches!(c, '.' | '!' | '?'));
                if let (Some(c), Some(last)) = (end, kept.last_mut()) {
                    if !last.ends_with(['.', '!', '?']) {
                        last.push(c);
                    }
                }
                out_owned.extend(kept);
                i += copies * len;
                skipped = true;
                break;
            }
        }
        if !skipped {
            out_owned.push(tokens[i].to_string());
            i += 1;
        }
    }
    out_owned.join(" ")
}

/// Cuts a looping ending: when the last 4+ words copy an earlier stretch of the same text
/// ("We finished the design work. We finished the design"), the copy is removed.
fn trim_loop(s: &str) -> String {
    let tokens: Vec<&str> = s.split_whitespace().collect();
    let norm: Vec<String> = tokens.iter().map(|t| t.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()).collect();
    let n = tokens.len();
    let mut cut = n;
    // Loops restart a sentence, so both copies must begin a sentence. This keeps deliberate
    // repeats inside a sentence ("I will call you and I will call you").
    let starts_sentence = |i: usize| i == 0 || tokens[i - 1].ends_with(['.', '!', '?']);
    // Earliest start j whose whole remainder repeats words found earlier.
    'outer: for j in 1..n {
        let len = n - j;
        if len < 4 {
            break;
        }
        if !starts_sentence(j) {
            continue;
        }
        for k in (0..j).filter(|&k| starts_sentence(k)) {
            if k + len > j {
                break;
            }
            if norm[k..k + len] == norm[j..n] {
                cut = j;
                break 'outer;
            }
        }
    }
    if cut == n {
        return s.to_string();
    }
    // The remainder may itself loop several times; repeat until it is clean.
    trim_loop(&tokens[..cut].join(" "))
}

/// Whisper sometimes outputs the same sentence twice in a row on noisy audio; keep one copy.
fn drop_repeats(s: &str) -> String {
    let mut sentences: Vec<&str> = Vec::new();
    let mut start = 0;
    for (i, c) in s.char_indices() {
        if matches!(c, '.' | '!' | '?') {
            let end = i + c.len_utf8();
            if s[end..].starts_with(' ') || end == s.len() {
                sentences.push(s[start..end].trim());
                start = end;
            }
        }
    }
    if start < s.len() && !s[start..].trim().is_empty() {
        sentences.push(s[start..].trim());
    }
    let key = |t: &str| t.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect::<String>();
    let mut out: Vec<&str> = Vec::new();
    for t in sentences {
        // Short repeats ("No. No.") are often deliberate; only drop real sentences.
        let long = t.split_whitespace().count() >= 4;
        if long && out.last().map(|p| key(p) == key(t)).unwrap_or(false) {
            continue;
        }
        out.push(t);
    }
    out.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resampler_ratio() {
        let mut r = Resampler::new(48_000);
        let mut out = Vec::new();
        for _ in 0..10 {
            r.push(&vec![0.5; 4800], &mut out);
        }
        assert!((out.len() as i64 - 16_000).abs() <= 2, "{}", out.len());
        assert!(out.iter().all(|v| (*v - 0.5).abs() < 1e-6));
    }

    #[test]
    fn cleans_markers() {
        assert_eq!(clean(" [BLANK_AUDIO] "), "");
        assert_eq!(clean(" Hello (laughs) world."), "Hello world.");
        assert_eq!(clean(" *music* Hi."), "Hi.");
        assert_eq!(clean(" Thanks for watching!"), "");
        assert_eq!(clean(" Thank you."), "Thank you.");
        assert_eq!(clean(" We finished the design work last week. We finished the design"), "We finished the design work last week.");
        assert_eq!(
            clean(" The developers start on Monday. The developers start on Monday. The developers start on"),
            "The developers start on Monday."
        );
        assert_eq!(clean(" I said I will call you and I will call you."), "I said I will call you and I will call you.");
        assert_eq!(clean(" Monday Monday Monday Monday Monday Monday Monday"), "Monday");
        assert_eq!(clean(" Maybe. Maybe. Maybe. Maybe. Maybe."), "Maybe.");
        assert_eq!(clean(" Got it. Got it. Got it."), "Got it.");
        assert_eq!(clean(" See you on Monday. Monday Monday Monday Monday"), "See you on Monday.");
        assert_eq!(clean(" No, no, no, that is wrong."), "No, no, no, that is wrong.");
        assert_eq!(clean(" It was very, very good."), "It was very, very good.");
        assert_eq!(clean(" Right. Right."), "Right.");
        assert_eq!(clean(" Got it. Got it."), "Got it.");
        assert_eq!(clean(" Agreed. Ag"), "Agreed.");
        assert_eq!(clean(" Yes, yes, I agree."), "Yes, yes, I agree.");
        assert_eq!(clean(" Call Sam at 3.30 today. Call Sam at 3.30 today."), "Call Sam at 3.30 today.");
        assert_eq!(clean(" No. No. I said no."), "No. No. I said no.");
        assert_eq!(clean(" Is that really the plan. Is that really the plan?"), "Is that really the plan.");
    }

    fn noise(n: usize, amp: f32, seed: &mut u32) -> Vec<f32> {
        (0..n)
            .map(|_| {
                *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                ((*seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0) * amp
            })
            .collect()
    }

    fn tone(n: usize, amp: f32) -> Vec<f32> {
        (0..n).map(|i| (i as f32 * 2.0 * std::f32::consts::PI * 220.0 / RATE as f32).sin() * amp).collect()
    }

    #[test]
    fn detects_quiet_speech_over_room_noise() {
        // Levels measured on a built-in laptop microphone: room noise ≈ 0.004 RMS.
        let mut seed = 1;
        let mut s = Segmenter::new();
        let mut ev = Vec::new();
        s.push(&noise(RATE * 2, 0.007, &mut seed), &mut ev); // ≈0.004 RMS
        assert!(ev.is_empty(), "noise alone must not trigger");
        let voice: Vec<f32> = tone(RATE, 0.02).iter().zip(noise(RATE, 0.007, &mut seed)).map(|(a, b)| a + b).collect(); // ≈0.015 RMS
        s.push(&voice, &mut ev);
        assert!(matches!(ev.first(), Some(SegEvent::Start)), "quiet voice should start an utterance");
        s.push(&noise(RATE, 0.007, &mut seed), &mut ev);
        let ended = ev.iter().any(|e| matches!(e, SegEvent::End(u) if u.len() > RATE));
        assert!(ended, "silence after speech should end the utterance");
    }

    #[test]
    fn ignores_clicks() {
        let mut seed = 7;
        let mut s = Segmenter::new();
        let mut ev = Vec::new();
        s.push(&noise(RATE, 0.007, &mut seed), &mut ev);
        let mut click = noise(RATE / 25, 0.3, &mut seed); // 40 ms bump
        click.extend(noise(RATE, 0.007, &mut seed));
        s.push(&click, &mut ev);
        assert!(!ev.iter().any(|e| matches!(e, SegEvent::End(u) if !u.is_empty())));
    }

    #[test]
    fn meter_is_visible_for_quiet_mics() {
        assert!(meter(0.004) > 0.3);
        assert!(meter(0.0001) < 0.05);
        assert!((meter(0.1) - 1.0).abs() < 1e-6);
    }
}
