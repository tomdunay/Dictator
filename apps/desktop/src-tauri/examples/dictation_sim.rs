//! End-to-end check of the dictation engine with recorded speech instead of a live microphone.
//! Usage: cargo run --release --example dictation_sim -- <model.bin> <speech.wav 16 kHz mono 16-bit> [speech_rms] [noise_rms]
//! The speech is scaled to `speech_rms` (default 0.012, a quiet built-in laptop mic), separated by
//! silence, and mixed with background noise, then fed in 20 ms chunks exactly as the app does.
use dictator_lib::engine::{rms, SegEvent, Segmenter, Transcriber, RATE};
use std::time::Instant;
use whisper_rs::{WhisperContext, WhisperContextParameters};

fn read_wav(path: &str) -> Vec<f32> {
    let b = std::fs::read(path).expect("wav");
    let mut i = 12;
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let len = u32::from_le_bytes(b[i + 4..i + 8].try_into().unwrap()) as usize;
        if id == b"data" {
            return b[i + 8..(i + 8 + len).min(b.len())].chunks(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0).collect();
        }
        i += 8 + len + (len & 1);
    }
    panic!("no data chunk");
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let speech_rms: f32 = a.get(3).and_then(|s| s.parse().ok()).unwrap_or(0.012);
    let noise_rms: f32 = a.get(4).and_then(|s| s.parse().ok()).unwrap_or(0.004);
    let mut speech = read_wav(&a[2]);
    // Only scale by the voiced part's loudness.
    let voiced: Vec<f32> = speech.iter().copied().filter(|v| v.abs() > 0.01).collect();
    let g = speech_rms / rms(&voiced).max(1e-6);
    speech.iter_mut().for_each(|v| *v *= g);
    let mut audio = vec![0.0; RATE * 2];
    audio.extend(&speech);
    audio.extend(vec![0.0; RATE * 2]);
    let mut seed: u32 = 42;
    for v in audio.iter_mut() {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        *v += ((seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0) * noise_rms * 1.732;
    }
    println!("audio {:.1}s, speech rms {speech_rms}, noise rms {noise_rms}", audio.len() as f32 / RATE as f32);

    println!("system: {}", whisper_rs::print_system_info());
    let mut cp = WhisperContextParameters::default();
    cp.flash_attn(std::env::var("FA").is_ok());
    let ctx = WhisperContext::new_with_params(&a[1], cp).expect("model");
    let mut tr = Transcriber::new(&ctx, "en").unwrap();
    tr.beam = std::env::var("BEAM").ok().and_then(|v| v.parse().ok());
    tr.context = std::env::var("CONTEXT").unwrap_or_default();
    let mut seg = Segmenter::new();
    let mut ev = Vec::new();
    let mut partial_at = 0;
    let mut typed = String::new();
    for (n, chunk) in audio.chunks(RATE / 50).enumerate() {
        let t = n as f32 * 0.02;
        seg.push(chunk, &mut ev);
        for e in ev.drain(..) {
            match e {
                SegEvent::Start => {
                    partial_at = 0;
                    println!("[{t:5.2}s] speech started (noise floor {:.4}, threshold {:.4})", seg.noise_floor(), seg.threshold());
                }
                SegEvent::End(u) => {
                    let t0 = Instant::now();
                    let text = if u.is_empty() { String::new() } else { tr.transcribe(&u, std::env::var("FAST").is_ok()) };
                    println!("[{t:5.2}s] FINAL ({:.1}s audio, {} ms): {text:?}", u.len() as f32 / RATE as f32, t0.elapsed().as_millis());
                    // Like the app: the text before the cursor becomes part of the prompt.
                    if std::env::var("FOLLOW").is_ok() {
                        typed = format!("{typed} {text}");
                        let recent: String = typed.chars().rev().take(250).collect::<Vec<_>>().into_iter().rev().collect();
                        tr.context = format!("{} {}", std::env::var("CONTEXT").unwrap_or_default(), recent.trim());
                    }
                }
            }
        }
        let len = seg.current().len();
        if std::env::var("NO_PARTIALS").is_err() && seg.speaking() && len >= RATE * 2 / 5 && len >= partial_at + RATE / 2 {
            partial_at = len;
            let t0 = Instant::now();
            let p = tr.transcribe(seg.current(), true);
            println!("[{t:5.2}s]   partial ({} ms): {p:?}", t0.elapsed().as_millis());
        }
    }
    if let Some(u) = seg.flush() {
        println!("flush: {:?}", tr.transcribe(&u, false));
    }
}
