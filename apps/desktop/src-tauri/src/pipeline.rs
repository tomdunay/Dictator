//! The dictation pipeline without any app or microphone code: audio chunks in, events out.
//! The app feeds it from the microphone (dictation.rs); examples/asr_bench.rs feeds it
//! recordings in real time to measure accuracy and latency with exactly the same code.
//!
//! Two lanes, like phone and cloud dictation:
//!  • fast lane (small model): live previews while the user talks, and a quick draft of each
//!    sentence the moment they pause;
//!  • accurate lane (larger model, optional): re-reads each finished sentence; its text replaces
//!    the draft.

use crate::engine::{default_threads, meter, Resampler, SegConfig, SegEvent, Segmenter, Transcriber, RATE};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use whisper_rs::WhisperContext;

/// Everything that can be tuned; defaults are what the app uses.
#[derive(Clone, Debug)]
pub struct Tuning {
    pub seg: SegConfig,
    /// A new preview is requested after this much new audio (samples)…
    pub partial_every: usize,
    /// …or when the speaker pauses this long (ms), so the draft is ready when the sentence ends.
    pub pause_preview_ms: u32,
    /// No preview for utterances shorter than this (samples).
    pub first_preview: usize,
    /// Threads for each lane (None: automatic).
    pub fast_threads: Option<i32>,
    pub accurate_threads: Option<i32>,
    /// Beam width for finished sentences (1 = greedy).
    pub beam: i32,
    /// Encoder margin for previews / finished sentences.
    pub fast_margin: i32,
    pub margin: i32,
    /// When the quick draft's least certain word is at least this likely, the accurate model
    /// is skipped and the draft becomes final (above 1 = always run the accurate model).
    pub trust_draft: f32,
    /// Beam width for the quick draft of each sentence (1: reuse the last live preview when it
    /// covered the whole sentence, the quickest option).
    pub draft_beam: i32,
    /// See Transcriber::min_ctx / fast_loop_guard.
    pub min_ctx: i32,
    pub fast_loop_guard: bool,
    pub no_speech_drop: f32,
}

impl Default for Tuning {
    fn default() -> Self {
        Self {
            seg: SegConfig::default(),
            partial_every: RATE / 2,
            pause_preview_ms: 140,
            first_preview: RATE * 2 / 5,
            fast_threads: None,
            accurate_threads: None,
            beam: 5,
            fast_margin: 64,
            margin: 192,
            trust_draft: 0.5,
            draft_beam: 1,
            min_ctx: 256,
            fast_loop_guard: true,
            no_speech_drop: 0.7,
        }
    }
}

#[derive(Clone, Debug)]
pub enum Event {
    /// The user started / stopped talking.
    Speech(bool),
    /// Meter level 0..1.
    Level(f32),
    /// Live preview of the current sentence ("" clears it).
    Partial(String),
    /// A finished sentence. `draft`: quick version; a more accurate one follows with the same id.
    Final { id: u64, text: String, draft: bool },
    Warning(String),
    Error(String),
}

pub type Sink = Arc<dyn Fn(Event) + Send + Sync>;

pub struct Models {
    pub main: Arc<WhisperContext>,
    /// Small model for the fast lane, when it differs from `main`.
    pub preview: Option<Arc<WhisperContext>>,
    /// Show a "model is slow" hint when running a single, large model.
    pub main_is_small: bool,
}

enum Job {
    Preview { id: u64, audio: Vec<f32> },
    /// A finished sentence. `voiced`: samples up to the end of speech (a preview that covered
    /// them can be reused instead of transcribing again).
    Sentence { id: u64, audio: Vec<f32>, voiced: usize },
}

struct WorkerRole {
    /// Sentences from this worker are quick drafts that a more accurate pass will replace.
    draft: bool,
    /// This worker draws the live text (and so clears it when a sentence is done).
    previews: bool,
    /// Use the quick settings for sentences too.
    fast_sentences: bool,
    /// Warn once if this worker falls behind.
    slow_warning: Option<&'static str>,
}

type Context = Arc<Mutex<String>>;
/// Drafts the fast lane was sure of, by utterance id, for the accurate lane to accept as they are.
type Trusted = Arc<Mutex<std::collections::HashMap<u64, String>>>;

/// Runs Whisper on its own thread so the microphone never waits for it. Sentences are always
/// transcribed, in order; a preview is skipped when a newer one or a sentence is waiting.
fn whisper_worker(sink: Sink, mut tr: Transcriber, jobs: mpsc::Receiver<Job>, busy: Arc<AtomicBool>, role: WorkerRole, context: Context, trusted: Trusted, trust: f32) {
    let mut done_id = 0u64;
    let mut warned = false;
    let mut queue: VecDeque<Job> = VecDeque::new();
    // Most recent preview: (utterance id, samples it covered, text).
    let mut last_preview: (u64, usize, String, f32) = (0, 0, String::new(), 0.0);
    loop {
        if queue.is_empty() {
            match jobs.recv() {
                Ok(j) => queue.push_back(j),
                Err(_) => break,
            }
        }
        while let Ok(j) = jobs.try_recv() {
            queue.push_back(j);
        }
        let backlog = queue.iter().filter(|j| matches!(j, Job::Sentence { .. })).count();
        let job = match queue.iter().position(|j| matches!(j, Job::Sentence { .. })) {
            Some(i) => queue.remove(i).unwrap(),
            None => {
                let last = queue.pop_back().unwrap();
                queue.clear();
                last
            }
        };
        busy.store(true, Ordering::SeqCst);
        tr.context = context.lock().unwrap().clone();
        match job {
            Job::Preview { id, audio } => {
                if id > done_id {
                    let text = tr.transcribe(&audio, true);
                    last_preview = (id, audio.len(), text.clone(), tr.confidence);
                    let finished = queue.iter().any(|j| matches!(j, Job::Sentence { id: f, .. } if *f == id));
                    if !text.is_empty() && !finished {
                        sink(Event::Partial(text));
                    }
                }
            }
            Job::Sentence { id, audio, voiced } => {
                done_id = done_id.max(id);
                let started = Instant::now();
                let reuse = role.previews && role.fast_sentences && last_preview.0 == id && last_preview.1 >= voiced && !last_preview.2.is_empty();
                let accepted = if role.draft { None } else { trusted.lock().unwrap().remove(&id) };
                let mut confidence = 0.0;
                let text = if audio.is_empty() {
                    String::new()
                } else if let Some(t) = accepted {
                    t
                } else if reuse {
                    confidence = last_preview.3;
                    std::mem::take(&mut last_preview.2)
                } else {
                    let t = tr.transcribe(&audio, role.fast_sentences);
                    confidence = tr.confidence;
                    t
                };
                if role.draft && confidence >= trust && !text.is_empty() {
                    trusted.lock().unwrap().insert(id, text.clone());
                }
                if role.previews {
                    sink(Event::Partial(String::new()));
                }
                // The accurate pass always reports, even when empty, so a draft can be withdrawn.
                if !text.is_empty() || !role.draft {
                    sink(Event::Final { id, text, draft: role.draft });
                }
                let secs = audio.len() as f32 / RATE as f32;
                let slow = backlog >= 3 || (secs > 1.0 && started.elapsed().as_secs_f32() > secs * 1.5);
                if let Some(msg) = role.slow_warning {
                    if slow && !warned {
                        warned = true;
                        sink(Event::Warning(msg.into()));
                    }
                }
            }
        }
        busy.store(false, Ordering::SeqCst);
    }
}

type Lane = (mpsc::Sender<Job>, Arc<AtomicBool>, std::thread::JoinHandle<()>);

fn spawn_worker(name: &str, sink: &Sink, tr: Transcriber, role: WorkerRole, context: &Context, trusted: &Trusted, trust: f32) -> Result<Lane, String> {
    let busy = Arc::new(AtomicBool::new(false));
    let (tx, rx) = mpsc::channel::<Job>();
    let sink = sink.clone();
    let b = busy.clone();
    let ctx = context.clone();
    let tru = trusted.clone();
    let handle = std::thread::Builder::new()
        .name(name.into())
        .spawn(move || whisper_worker(sink, tr, rx, b, role, ctx, tru, trust))
        .map_err(|e| e.to_string())?;
    Ok((tx, busy, handle))
}

fn start_lanes(models: &Models, language: &str, t: &Tuning, sink: &Sink, context: &Context) -> Result<(Lane, Option<Lane>), String> {
    let cores = default_threads();
    let trusted: Trusted = Arc::default();
    if let Some(prev) = &models.preview {
        let mut fast = Transcriber::with_threads(prev, language, Some(t.fast_threads.unwrap_or((cores * 3 / 4).max(2))))?;
        fast.fast_margin = t.fast_margin;
        fast.min_ctx = t.min_ctx;
        fast.no_speech_drop = t.no_speech_drop;
        fast.fast_loop_guard = t.fast_loop_guard;
        let careful_drafts = t.draft_beam > 1;
        if careful_drafts {
            fast.beam = Some(t.draft_beam);
        }
        let mut accurate = Transcriber::with_threads(&models.main, language, Some(t.accurate_threads.unwrap_or(cores)))?;
        accurate.beam = Some(t.beam);
        accurate.margin = t.margin;
        accurate.min_ctx = t.min_ctx;
        accurate.no_speech_drop = t.no_speech_drop;
        let fast_lane = spawn_worker("whisper-preview", sink, fast, WorkerRole { draft: true, previews: true, fast_sentences: !careful_drafts, slow_warning: None }, context, &trusted, t.trust_draft)?;
        let accurate_lane = spawn_worker(
            "whisper-accurate",
            sink,
            accurate,
            WorkerRole {
                draft: false,
                previews: false,
                fast_sentences: false,
                slow_warning: Some("The accurate speech model can't keep up on this computer, so corrections arrive late. For quicker results, choose a smaller model in Dictation → Settings."),
            },
            context,
            &trusted,
            t.trust_draft,
        )?;
        Ok((fast_lane, Some(accurate_lane)))
    } else {
        let mut tr = Transcriber::with_threads(&models.main, language, Some(t.accurate_threads.unwrap_or(cores)))?;
        tr.beam = Some(t.beam);
        tr.fast_margin = t.fast_margin;
        tr.margin = t.margin;
        tr.min_ctx = t.min_ctx;
        tr.no_speech_drop = t.no_speech_drop;
        tr.fast_loop_guard = t.fast_loop_guard;
        let slow_warning = (!models.main_is_small)
            .then_some("This speech model is slow on this computer. For faster dictation, also download Whisper Base (English): it will show your words live while this model checks them.");
        let lane = spawn_worker("whisper", sink, tr, WorkerRole { draft: false, previews: true, fast_sentences: false, slow_warning }, context, &trusted, t.trust_draft)?;
        Ok((lane, None))
    }
}

/// Runs until `stop` is set or `audio` disconnects. `rate`: sample rate of the mono chunks.
/// `on_ready` is called once the speech engine is set up (or failed to be).
#[allow(clippy::too_many_arguments)]
pub fn run(
    models: Models,
    language: &str,
    tuning: Tuning,
    rate: u32,
    audio: mpsc::Receiver<Vec<f32>>,
    errors: Option<mpsc::Receiver<String>>,
    stop: Arc<AtomicBool>,
    sink: Sink,
    context: Context,
    on_ready: impl FnOnce(Result<(), String>),
) {
    let (fast, accurate) = match start_lanes(&models, language, &tuning, &sink, &context) {
        Ok(l) => l,
        Err(e) => {
            on_ready(Err(e));
            return;
        }
    };
    on_ready(Ok(()));
    let (fast_tx, fast_busy, fast_handle) = fast;

    let mut rs = Resampler::new(rate);
    let mut seg = Segmenter::with_config(tuning.seg.clone());
    let mut buf: Vec<f32> = Vec::new();
    let mut events: Vec<SegEvent> = Vec::new();
    let mut last_level_emit = Instant::now();
    let mut loudest = 0f32;
    let started = Instant::now();
    let mut warned = false;
    let mut utt_id = 0u64;
    let mut partial_at = 0usize; // utterance length at the last preview request
    let end_silence = tuning.seg.end_silence_ms as usize * RATE / 1000;

    let send_sentence = |id: u64, audio: Vec<f32>, voiced: usize| {
        if let Some((acc_tx, _, _)) = &accurate {
            let _ = acc_tx.send(Job::Sentence { id, audio: audio.clone(), voiced });
        }
        let _ = fast_tx.send(Job::Sentence { id, audio, voiced });
    };

    loop {
        if let Some(Ok(e)) = errors.as_ref().map(|r| r.try_recv()) {
            sink(Event::Error(e));
            break;
        }
        let stopping = stop.load(Ordering::SeqCst);
        buf.clear();
        let mut disconnected = false;
        match audio.recv_timeout(Duration::from_millis(30)) {
            Ok(chunk) => rs.push(&chunk, &mut buf),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => disconnected = true,
        }
        while let Ok(chunk) = audio.try_recv() {
            rs.push(&chunk, &mut buf);
        }
        let batch_level = crate::engine::rms(&buf);
        loudest = loudest.max(buf.iter().fold(0f32, |m, v| m.max(v.abs())));

        events.clear();
        seg.push(&buf, &mut events);
        for ev in events.drain(..) {
            match ev {
                SegEvent::Start => {
                    utt_id += 1;
                    partial_at = 0;
                    sink(Event::Speech(true));
                }
                SegEvent::End(audio) => {
                    sink(Event::Speech(false));
                    let voiced = audio.len().saturating_sub(end_silence);
                    send_sentence(utt_id, audio, voiced);
                }
            }
        }

        if last_level_emit.elapsed() >= Duration::from_millis(50) && !buf.is_empty() {
            last_level_emit = Instant::now();
            sink(Event::Level(meter(batch_level)));
        }
        if !warned && started.elapsed() > Duration::from_secs(4) && loudest < 0.0005 {
            warned = true;
            sink(Event::Warning(
                "No sound is coming from the microphone. Check that it isn't muted, or pick another microphone in Dictation → Settings.".into(),
            ));
        }

        // Ask for a live preview whenever the fast lane is free and there is new speech.
        if seg.speaking() && !fast_busy.load(Ordering::SeqCst) {
            let len = seg.current().len();
            let paused = seg.silence_ms() >= tuning.pause_preview_ms && partial_at < seg.voiced_until() + RATE / 20;
            if len >= tuning.first_preview && (len >= partial_at + tuning.partial_every || paused) {
                partial_at = len;
                let _ = fast_tx.send(Job::Preview { id: utt_id, audio: seg.current().to_vec() });
            }
        }

        if stopping || disconnected {
            if let Some(audio) = seg.flush() {
                let voiced = audio.len();
                send_sentence(utt_id, audio, voiced);
            }
            break;
        }
    }
    // Let Whisper finish what was said before stopping.
    drop(fast_tx);
    let _ = fast_handle.join();
    if let Some((acc_tx, _, acc_handle)) = accurate {
        drop(acc_tx);
        let _ = acc_handle.join();
    }
    sink(Event::Partial(String::new()));
    sink(Event::Speech(false));
}
