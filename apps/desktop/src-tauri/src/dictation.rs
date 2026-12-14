//! Local dictation session (PLAN.md § 7.1): microphone (cpal) → 16 kHz mono → speech detection
//! → Whisper.
//!
//! Two passes, like phone and cloud dictation:
//!  • a small, fast model (Whisper Base) shows grey text live while the user talks and types a
//!    quick draft the moment they pause;
//!  • the model chosen in Settings (e.g. Large v3 Turbo) re-reads each finished sentence and
//!    the draft is replaced with its more accurate text a moment later.
//! With only one model downloaded, that model does both jobs.
//!
//! Events to the UI:
//!   `dictation://device`  { name, rate }            which microphone is in use
//!   `dictation://level`   0..1                       meter (dB scale)
//!   `dictation://speech`  bool                       the user started / stopped talking
//!   `dictation://partial` string                     live preview of the current sentence
//!   `dictation://final`   { id, text, draft }        a finished sentence (draft: quick version)
//!   `dictation://warning` string                     e.g. the microphone is sending silence
//!   `dictation://error`   string
//! Audio stays in memory and is dropped after transcription; nothing is written to disk.

use crate::pipeline::{self, Event, Models, Sink, Tuning};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use whisper_rs::{WhisperContext, WhisperContextParameters};


struct Session {
    stop: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);
/// Loaded models stay warm between sessions: (model id, context).
static MODELS_LOADED: Mutex<Vec<(String, Arc<WhisperContext>)>> = Mutex::new(Vec::new());

/// Words that prime Whisper: the user's custom words and names found in the document.
/// Updated by the editor as the user writes.
static CONTEXT: LazyLock<Arc<Mutex<String>>> = LazyLock::new(|| Arc::new(Mutex::new(String::new())));

#[tauri::command]
pub fn dictation_context(prompt: String) {
    // Whisper reads at most ~224 prompt tokens.
    let chars: Vec<char> = prompt.chars().collect();
    let kept: String = chars[chars.len().saturating_sub(700)..].iter().collect();
    *CONTEXT.lock().unwrap() = kept;
}

pub fn forget_model() {
    MODELS_LOADED.lock().unwrap().clear();
}

fn downloaded_asr(app: &AppHandle) -> Vec<&'static crate::models::ModelDef> {
    use crate::models::{is_downloaded, Kind, MODELS};
    MODELS.iter().filter(|m| m.kind == Kind::Asr && is_downloaded(app, m)).collect()
}

/// The model chosen in Settings if it is downloaded, otherwise the largest downloaded one.
fn resolve_model(app: &AppHandle, requested: &str) -> Result<&'static crate::models::ModelDef, String> {
    let mut have = downloaded_asr(app);
    if have.is_empty() && crate::models::adopt_found_models(app) > 0 {
        have = downloaded_asr(app);
    }
    if let Some(m) = have.iter().find(|m| m.id == requested) {
        return Ok(m);
    }
    have.iter()
        .max_by_key(|m| (m.rank, m.size))
        .copied()
        .ok_or_else(|| {
            format!(
                "No speech model is ready yet. Open Dictation → Settings and download one (Whisper Base is the quickest).{}",
                crate::models::describe_models_folder(app)
            )
        })
}

/// The quickest downloaded model that handles the language, if it is quicker than the main one.
fn preview_model(app: &AppHandle, main: &crate::models::ModelDef, language: &str) -> Option<&'static crate::models::ModelDef> {
    downloaded_asr(app)
        .into_iter()
        .filter(|m| m.rank < main.rank)
        .filter(|m| !m.id.contains(".en") || language == "en")
        .min_by_key(|m| (m.rank, m.size))
}

fn load(app: &AppHandle, m: &crate::models::ModelDef) -> Result<Arc<WhisperContext>, String> {
    if let Some((_, ctx)) = MODELS_LOADED.lock().unwrap().iter().find(|(id, _)| id == m.id) {
        return Ok(ctx.clone());
    }
    let path = crate::models::model_path(app, m.id)?;
    let mut params = WhisperContextParameters::default();
    params.use_gpu = cfg!(any(feature = "cuda", feature = "vulkan", feature = "metal", target_os = "macos"));
    let ctx = WhisperContext::new_with_params(&path, params).map_err(|e| format!("Could not load {}: {e}", m.label))?;
    let ctx = Arc::new(ctx);
    let mut cache = MODELS_LOADED.lock().unwrap();
    cache.retain(|(id, _)| id != m.id);
    cache.push((m.id.to_string(), ctx.clone()));
    // Keep at most the two models in use.
    while cache.len() > 2 {
        cache.remove(0);
    }
    Ok(ctx)
}

struct Engines {
    main_id: String,
    main: Arc<WhisperContext>,
    preview: Option<Arc<WhisperContext>>,
}

#[derive(Serialize, Clone)]
struct Final {
    id: u64,
    text: String,
    /// Quick version from the preview model; a more accurate one follows with the same id.
    draft: bool,
}

#[derive(Serialize, Clone)]
struct DeviceInfo {
    name: String,
    rate: u32,
}

#[tauri::command]
pub fn audio_devices() -> Vec<String> {
    let host = cpal::default_host();
    host.input_devices()
        .map(|it| it.filter_map(|d| d.description().ok().map(|x| x.name().to_string())).collect())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn dictation_start(app: AppHandle, model: String, device: Option<String>, language: String) -> Result<(), String> {
    dictation_stop_inner();
    // Loading models takes a second or two; do it off the UI thread.
    let app2 = app.clone();
    let lang2 = language.clone();
    let engines = tauri::async_runtime::spawn_blocking(move || -> Result<Engines, String> {
        whisper_rs::install_logging_hooks();
        let main = resolve_model(&app2, &model)?;
        let main_ctx = load(&app2, main)?;
        let preview = match preview_model(&app2, main, &lang2) {
            Some(p) => load(&app2, p).ok(),
            None => None,
        };
        Ok(Engines { main_id: main.id.to_string(), main: main_ctx, preview })
    })
    .await
    .map_err(|e| e.to_string())??;

    let stop = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let stop2 = stop.clone();
    let worker = std::thread::Builder::new()
        .name("dictation".into())
        .spawn(move || run_session(app, engines, device, language, stop2, ready_tx))
        .map_err(|e| e.to_string())?;
    match ready_rx.recv_timeout(Duration::from_secs(10)) {
        Ok(Ok(())) => {
            *SESSION.lock().unwrap() = Some(Session { stop, worker: Some(worker) });
            Ok(())
        }
        Ok(Err(e)) => Err(e),
        Err(_) => {
            stop.store(true, Ordering::SeqCst);
            Err("The microphone did not start in time.".into())
        }
    }
}

fn dictation_stop_inner() {
    let s = SESSION.lock().unwrap().take();
    if let Some(mut s) = s {
        s.stop.store(true, Ordering::SeqCst);
        if let Some(w) = s.worker.take() {
            let _ = w.join();
        }
    }
}

#[tauri::command]
pub async fn dictation_stop() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(dictation_stop_inner).await.map_err(|e| e.to_string())
}

/// Opens one input stream of sample type `T`, mixing all channels down to mono f32.
fn build_input<T>(device: &cpal::Device, config: &cpal::StreamConfig, tx: &mpsc::Sender<Vec<f32>>, err_tx: &mpsc::Sender<String>) -> Result<cpal::Stream, String>
where
    T: cpal::SizedSample + Send + 'static,
    f32: cpal::FromSample<T>,
{
    let channels = (config.channels as usize).max(1);
    let tx = tx.clone();
    let err_tx = err_tx.clone();
    device
        .build_input_stream::<T, _, _>(
            config.clone(),
            move |data: &[T], _| {
                let mono: Vec<f32> = data
                    .chunks(channels)
                    .map(|f| f.iter().map(|&s| <f32 as cpal::FromSample<T>>::from_sample_(s)).sum::<f32>() / channels as f32)
                    .collect();
                let _ = tx.send(mono);
            },
            move |e: cpal::Error| {
                let _ = err_tx.send(format!("Microphone error: {e}"));
            },
            None,
        )
        .map_err(|e| e.to_string())
}

/// Builds a stream for any sample format the audio system can deliver.
fn build_any(device: &cpal::Device, cfg: &cpal::SupportedStreamConfig, tx: &mpsc::Sender<Vec<f32>>, err_tx: &mpsc::Sender<String>) -> Result<cpal::Stream, String> {
    use cpal::SampleFormat as F;
    let config = cfg.config();
    match cfg.sample_format() {
        F::F32 => build_input::<f32>(device, &config, tx, err_tx),
        F::F64 => build_input::<f64>(device, &config, tx, err_tx),
        F::I8 => build_input::<i8>(device, &config, tx, err_tx),
        F::I16 => build_input::<i16>(device, &config, tx, err_tx),
        // 24-bit is what many laptop microphone arrays (Cirrus Logic, Realtek, Intel) deliver.
        F::I24 => build_input::<cpal::I24>(device, &config, tx, err_tx),
        F::I32 => build_input::<i32>(device, &config, tx, err_tx),
        F::I64 => build_input::<i64>(device, &config, tx, err_tx),
        F::U8 => build_input::<u8>(device, &config, tx, err_tx),
        F::U16 => build_input::<u16>(device, &config, tx, err_tx),
        F::U24 => build_input::<cpal::U24>(device, &config, tx, err_tx),
        F::U32 => build_input::<u32>(device, &config, tx, err_tx),
        F::U64 => build_input::<u64>(device, &config, tx, err_tx),
        other => Err(format!("unsupported sample format {other}")),
    }
}

/// Every way this microphone can be opened, best first: its own default, then each format it
/// supports (preferring 16 kHz or 48 kHz, few channels, float or 16-bit samples).
fn candidate_configs(device: &cpal::Device) -> Vec<cpal::SupportedStreamConfig> {
    use cpal::SampleFormat as F;
    let mut out: Vec<cpal::SupportedStreamConfig> = Vec::new();
    if let Ok(c) = device.default_input_config() {
        out.push(c);
    }
    let mut extra: Vec<cpal::SupportedStreamConfig> = Vec::new();
    if let Ok(ranges) = device.supported_input_configs() {
        for r in ranges {
            let (lo, hi) = (r.min_sample_rate(), r.max_sample_rate());
            for want in [16_000u32, 48_000, 44_100] {
                if lo <= want && want <= hi {
                    extra.push(r.clone().with_sample_rate(want));
                }
            }
            extra.push(r.with_max_sample_rate());
        }
    }
    let rank = |f: F| match f {
        F::F32 => 0,
        F::I16 => 1,
        F::I24 => 2,
        F::I32 => 3,
        _ => 4,
    };
    extra.sort_by_key(|c| (rank(c.sample_format()), c.channels(), c.sample_rate() != 48_000 && c.sample_rate() != 16_000));
    for c in extra {
        let dup = out.iter().any(|o| o.channels() == c.channels() && o.sample_rate() == c.sample_rate() && o.sample_format() == c.sample_format());
        if !dup {
            out.push(c);
        }
    }
    out
}

fn open_stream(device_name: Option<String>, tx: mpsc::Sender<Vec<f32>>, err_tx: mpsc::Sender<String>) -> Result<(cpal::Stream, u32, String), String> {
    let host = cpal::default_host();
    let device = match device_name.as_deref() {
        Some(name) => host
            .input_devices()
            .map_err(|e| e.to_string())?
            .find(|d| d.description().map(|x| x.name() == name).unwrap_or(false))
            .or_else(|| host.default_input_device()),
        None => host.default_input_device(),
    }
    .ok_or("No microphone was found. Connect one and try again.")?;
    let name = device.description().map(|d| d.name().to_string()).unwrap_or_else(|_| "Microphone".into());

    let candidates = candidate_configs(&device);
    if candidates.is_empty() {
        return Err(format!(
            "{name} did not report any recording formats. In Windows Sound settings, check that it is enabled, or pick another microphone in Dictation → Settings."
        ));
    }
    // Some microphones refuse their own default setting; try every format they list.
    let mut errors: Vec<String> = Vec::new();
    for cfg in &candidates {
        let attempt = build_any(&device, cfg, &tx, &err_tx).and_then(|stream| stream.play().map(|_| stream).map_err(|e| e.to_string()));
        match attempt {
            Ok(stream) => return Ok((stream, cfg.sample_rate(), name)),
            Err(e) => errors.push(format!("{} Hz, {} ch, {}: {e}", cfg.sample_rate(), cfg.channels(), cfg.sample_format())),
        }
    }
    // Windows reports these as signed numbers: E_ACCESSDENIED, AUDCLNT_E_DEVICE_IN_USE,
    // AUDCLNT_E_DEVICE_INVALIDATED.
    let all = errors.join("; ").to_lowercase();
    Err(if all.contains("denied") || all.contains("permission") || all.contains("-2147024891") {
        "Microphone access was denied. In Windows Settings → Privacy & security → Microphone, turn on \"Microphone access\" and \"Let desktop apps access your microphone\".".to_string()
    } else if all.contains("in use") || all.contains("busy") || all.contains("exclusive") || all.contains("-2004287478") {
        format!("{name} is being used by another app in exclusive mode. Close that app (or turn off \"Allow applications to take exclusive control\" in the microphone's Sound settings) and try again.")
    } else if all.contains("-2004287484") || all.contains("not available") || all.contains("no longer") {
        format!("{name} was disconnected or disabled. Check it in Windows Sound settings, or pick another microphone in Dictation → Settings.")
    } else {
        format!("Could not open {name}. Tried {} settings: {}", errors.len(), errors.join("; "))
    })
}

fn run_session(app: AppHandle, engines: Engines, device: Option<String>, language: String, stop: Arc<AtomicBool>, ready: mpsc::Sender<Result<(), String>>) {
    let (tx, rx) = mpsc::channel::<Vec<f32>>();
    let (err_tx, err_rx) = mpsc::channel::<String>();
    // The stream must live on this thread (it is not Send on every platform).
    let (stream, rate, name) = match open_stream(device, tx, err_tx) {
        Ok(s) => s,
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    let models = Models { main: engines.main, preview: engines.preview, main_is_small: engines.main_id == "whisper-base.en" };
    let emitter = app.clone();
    let sink: Sink = Arc::new(move |e: Event| {
        let _ = match e {
            Event::Speech(b) => emitter.emit("dictation://speech", b),
            Event::Level(l) => emitter.emit("dictation://level", l),
            Event::Partial(t) => emitter.emit("dictation://partial", t),
            Event::Final { id, text, draft } => emitter.emit("dictation://final", Final { id, text, draft }),
            Event::Warning(w) => emitter.emit("dictation://warning", w),
            Event::Error(e) => emitter.emit("dictation://error", e),
        };
    });
    let device_info = DeviceInfo { name, rate };
    pipeline::run(models, &language, Tuning::default(), rate, rx, Some(err_rx), stop, sink, CONTEXT.clone(), |r| {
        let ok = r.is_ok();
        let _ = ready.send(r);
        if ok {
            let _ = app.emit("dictation://device", device_info);
        }
    });
    drop(stream);
}

#[cfg(test)]
mod mic_tests {
    use super::*;
    use cpal::traits::HostTrait;

    /// Needs a real microphone: cargo test --release --lib mic_tests -- --ignored --nocapture
    #[test]
    #[ignore]
    fn opens_every_format_the_microphone_offers() {
        let host = cpal::default_host();
        let device = host.default_input_device().expect("no microphone");
        let name = device.description().map(|d| d.name().to_string()).unwrap_or_default();
        let configs = candidate_configs(&device);
        println!("{name}: {} candidate settings", configs.len());
        assert!(!configs.is_empty());
        for cfg in configs {
            let (tx, rx) = mpsc::channel();
            let (etx, _erx) = mpsc::channel();
            let label = format!("{} Hz, {} ch, {}", cfg.sample_rate(), cfg.channels(), cfg.sample_format());
            match build_any(&device, &cfg, &tx, &etx).and_then(|s| s.play().map(|_| s).map_err(|e| e.to_string())) {
                Ok(stream) => {
                    std::thread::sleep(Duration::from_millis(400));
                    drop(stream);
                    let samples: usize = rx.try_iter().map(|c: Vec<f32>| c.len()).sum();
                    println!("  OK   {label}: {samples} samples in 0.4 s");
                }
                Err(e) => println!("  FAIL {label}: {e}"),
            }
        }
        let (tx, rx) = mpsc::channel();
        let (etx, _erx) = mpsc::channel();
        let (stream, rate, _) = open_stream(None, tx, etx).expect("open_stream");
        std::thread::sleep(Duration::from_millis(400));
        drop(stream);
        let got: usize = rx.try_iter().map(|c: Vec<f32>| c.len()).sum();
        println!("open_stream picked {rate} Hz and delivered {got} samples");
        assert!(got > rate as usize / 10);
    }
}
