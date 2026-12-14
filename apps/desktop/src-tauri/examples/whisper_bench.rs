//! Times single Whisper calls with different settings, to find fixed per-call costs.
use std::time::Instant;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let ctx = WhisperContext::new_with_params(&a[1], WhisperContextParameters::default()).unwrap();
    let mut st = ctx.create_state().unwrap();
    let audio: Vec<f32> = (0..16000 * 11 / 10).map(|i| (i as f32 * 0.07).sin() * 0.05).collect();
    for (name, actx, threads) in [("ctx128 t8", 128, 8), ("ctx128 t8 again", 128, 8), ("ctx64 t8", 64, 8), ("ctx1500 t8", 1500, 8), ("ctx128 t1", 128, 1)] {
        let mut p = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        p.set_n_threads(threads);
        p.set_language(Some("en"));
        p.set_no_context(true);
        p.set_no_timestamps(true);
        p.set_temperature_inc(0.0);
        p.set_print_progress(false);
        p.set_audio_ctx(actx);
        let t = Instant::now();
        st.full(p, &audio).unwrap();
        println!("{name}: {} ms, {} segments", t.elapsed().as_millis(), st.full_n_segments());
    }
}
