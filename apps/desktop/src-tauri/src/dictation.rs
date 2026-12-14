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
    let have = downloaded_asr(app);
    if let Some(m) = have.iter().find(|m| m.id == requested) {
        return Ok(m);
    }
    have.iter()
        .max_by_key(|m| (m.rank, m.size))
        .copied()
        .ok_or_else(|| "No speech model is downloaded yet. Open Dictation → Settings and download one (Whisper Base is the quickest).".into())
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
    let cfg = device.default_input_config().map_err(|e| format!("Microphone unavailable: {e}"))?;
    let channels = cfg.channels() as usize;
    let rate = cfg.sample_rate();
    let config: cpal::StreamConfig = cfg.config();
    let on_err = move |e: cpal::Error| {
        let _ = err_tx.send(format!("Microphone error: {e}"));
    };
    macro_rules! build {
        ($t:ty, $conv:expr) => {{
            let tx = tx.clone();
            device.build_input_stream::<$t, _, _>(
                config.clone(),
                move |data: &[$t], _| {
                    let mono: Vec<f32> = data.chunks(channels).map(|f| f.iter().map(|&s| $conv(s)).sum::<f32>() / channels as f32).collect();
                    let _ = tx.send(mono);
                },
                on_err,
                None,
            )
        }};
    }
    let stream = match cfg.sample_format() {
        cpal::SampleFormat::F32 => build!(f32, |s: f32| s),
        cpal::SampleFormat::I16 => build!(i16, |s: i16| s as f32 / 32768.0),
        cpal::SampleFormat::U16 => build!(u16, |s: u16| (s as f32 - 32768.0) / 32768.0),
        cpal::SampleFormat::I32 => build!(i32, |s: i32| s as f32 / 2_147_483_648.0),
        other => return Err(format!("Unsupported microphone sample format {other:?}")),
    }
    .map_err(|e| {
        let msg = e.to_string();
        if msg.to_lowercase().contains("denied") || msg.to_lowercase().contains("permission") {
            "Microphone access was denied. Allow Dictator to use the microphone in your system's privacy settings.".to_string()
        } else {
            format!("Could not open the microphone: {msg}")
        }
    })?;
    stream.play().map_err(|e| format!("Could not start the microphone: {e}"))?;
    Ok((stream, rate, name))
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
