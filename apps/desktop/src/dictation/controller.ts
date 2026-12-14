import { allCommands, getEditor } from "../commands/registry";
import { contextBefore, textBefore } from "../editor/textUtils";
import { isTauri } from "../files/io";
import { getState, setDictation, setDictationSettings, toast } from "../state/store";
import type { Action } from "./actions";
import { sanitizeActions } from "./actions";
import { execute, getLastInsertion, replaceInsertion, trackRange, untrackRange } from "./executor";
import type { Insertion } from "./executor";
import { runRules } from "./rules";
import { previewKey } from "../editor/extensions/DictationPreview";
import { buildWhisperPrompt } from "./whisperPrompt";

let contextTimer: number | undefined;
/** Tell the speech engine about custom words and names used in the document. */
function syncWhisperContext(delay = 300): void {
  if (!isTauri()) return;
  window.clearTimeout(contextTimer);
  contextTimer = window.setTimeout(async () => {
    const editor = getEditor();
    if (!editor || editor.isDestroyed) return;
    const s = getState().dictationSettings;
    const docText = editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n", " ");
    const prompt = buildWhisperPrompt(s.vocabulary ?? "", docText);
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("dictation_context", { prompt }).catch(() => undefined);
  }, delay);
}

/** Grey, not-yet-final text at the cursor while the user is talking. */
function showLivePreview(text: string): void {
  const editor = getEditor();
  if (!editor || editor.isDestroyed) return;
  if ((previewKey.getState(editor.state) ?? "") === text) return;
  editor.view.dispatch(editor.state.tr.setMeta(previewKey, text).setMeta("addToHistory", false));
}

/**
 * Dictation pipeline (PLAN.md § 7.1):
 *   mic → [Rust: VAD → Whisper] → final text → rules (instant) → language model polish/commands → document
 * In a plain browser (development), the Web Speech API stands in for the local recognizer.
 */

type Unlisten = () => void;

interface NluRequest {
  transcript: string;
  contextBefore: string;
  selection: string;
  rulesDraft: string;
  mode: string;
  language: string;
  commands: { id: string; label: string; examples: string[]; takesTarget: boolean }[];
  localModel: string;
  useCloud: boolean;
  cloudModel: string;
  warmUp?: boolean;
}

interface WebSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

let unlisteners: Unlisten[] = [];
let webRec: WebSpeechRecognition | null = null;
let queue: Promise<void> = Promise.resolve();
/** Model refinements run in their own lane, so typing never waits for them. */
let refineLane: Promise<void> = Promise.resolve();

/** Quick drafts typed from the fast model, waiting for the accurate model's version. */
const drafts = new Map<number, { ins: Insertion | null; transcript: string }>();
/** Sentences whose accurate version has arrived (a late draft for them is ignored). */
const settled = new Set<number>();

interface FinalEvent {
  id: number;
  text: string;
  draft: boolean;
}

/**
 * Words that suggest the user is giving an instruction or correcting themselves rather than
 * just talking. Only those sentences go to the (slower) understanding model; plain prose is
 * typed straight away, like a normal dictation app.
 */
const INTENT_WORDS =
  /\b(make|bold|italic|italics|underline|strike|delete|remove|erase|scratch|undo|redo|select|replace|change|capitali[sz]e|uppercase|lowercase|heading|title|bullet|bulleted|numbered|list|indent|outdent|align|centre|center|font|size|highlight|colou?r|insert|table|link|move|copy|paste|cut|new line|new paragraph|next line|actually|i mean|no wait|instead|correction|rather|go to|save|print|open|close|stop dictation|rewrite|tone|formal|formally|casual|friendlier|warmer|polite|diplomatic|persuasive|executive|soften|simplify|shorten|shorter|expand|grammar|comma|period|full stop|semicolon|colon|question mark|exclamation|quote|unquote|bracket|parenthes[ie]s|dash|hyphen)\b/i;

export function needsUnderstanding(transcript: string): boolean {
  return INTENT_WORDS.test(transcript);
}
let wantRunning = false;

export function voiceCommandCatalog(): NluRequest["commands"] {
  return allCommands()
    .filter((c) => c.voice && c.voice.length)
    .map((c) => ({ id: c.id, label: c.label, examples: c.voice!, takesTarget: !!c.takesTarget }));
}

export async function toggleDictation(): Promise<void> {
  if (getState().dictation.status === "off" || getState().dictation.status === "error") await startDictation();
  else await stopDictation();
}

export async function startDictation(): Promise<void> {
  const s = getState().dictationSettings;
  wantRunning = true;
  setDictation({ status: "starting", error: null, partial: "", level: 0, warning: null, speaking: false, device: "" });
  for (const d of drafts.values()) if (d.ins) untrackRange(d.ins);
  drafts.clear();
  settled.clear();
  getEditor()?.commands.focus();
  if (isTauri()) {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      const { invoke } = await import("@tauri-apps/api/core");
      unlisteners.push(await listen<number>("dictation://level", (e) => setDictation({ level: e.payload })));
      unlisteners.push(
        await listen<string>("dictation://partial", (e) => {
          setDictation({ partial: e.payload });
          showLivePreview(e.payload);
        }),
      );
      unlisteners.push(
        await listen<FinalEvent>("dictation://final", (e) => {
          // The fast lane clears the live text itself; only a single-model final clears it here.
          if (e.payload.draft || !drafts.size) {
            setDictation({ partial: "" });
            showLivePreview("");
          }
          enqueueFinal(e.payload);
        }),
      );
      unlisteners.push(await listen<{ name: string }>("dictation://device", (e) => setDictation({ device: e.payload.name })));
      unlisteners.push(await listen<boolean>("dictation://speech", (e) => setDictation({ speaking: e.payload })));
      unlisteners.push(await listen<string>("dictation://warning", (e) => setDictation({ warning: e.payload })));
      unlisteners.push(
        await listen<string>("dictation://status", (e) => {
          const st = e.payload as "listening" | "processing";
          setDictation({ status: st });
        }),
      );
      unlisteners.push(
        await listen<string>("dictation://error", (e) => {
          setDictation({ status: "error", error: e.payload });
          toast(e.payload);
        }),
      );
      syncWhisperContext(0);
      await invoke("dictation_start", { model: s.asrModel, device: s.inputDevice, language: s.language });
      const ed = getEditor();
      if (ed) {
        const onSel = () => syncWhisperContext();
        ed.on("selectionUpdate", onSel);
        unlisteners.push(() => ed.off("selectionUpdate", onSel));
      }
      setDictation({ status: "listening", engine: s.cloudEnabled ? "cloud" : "local" });
      void warmUp();
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      cleanup();
      setDictation({ status: "error", error: msg });
      toast(msg);
    }
    return;
  }
  // Browser fallback (development only): the Web Speech API.
  const W = window as unknown as { SpeechRecognition?: new () => WebSpeechRecognition; webkitSpeechRecognition?: new () => WebSpeechRecognition };
  const Ctor = W.SpeechRecognition ?? W.webkitSpeechRecognition;
  if (!Ctor) {
    setDictation({ status: "error", error: "Speech recognition is not available here. Use the desktop app, or try the Dictation Test Console." });
    toast("Speech recognition needs the desktop app. You can try the understanding engine in Dictation → Test Console.");
    wantRunning = false;
    return;
  }
  webRec = new Ctor();
  webRec.continuous = true;
  webRec.interimResults = true;
  webRec.lang = s.language === "en" ? "en-US" : s.language;
  webRec.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) enqueue(r[0].transcript);
      else interim += r[0].transcript;
    }
    setDictation({ partial: interim, level: interim ? 0.6 : 0.1, speaking: !!interim });
    showLivePreview(interim);
  };
  webRec.onerror = (e) => {
    if (e.error === "no-speech") return;
    setDictation({ status: "error", error: `Speech error: ${e.error}` });
  };
  webRec.onend = () => {
    if (wantRunning) webRec?.start();
  };
  webRec.start();
  setDictation({ status: "listening", engine: "browser" });
}

function cleanup() {
  unlisteners.forEach((u) => u());
  unlisteners = [];
}

export async function stopDictation(): Promise<void> {
  wantRunning = false;
  if (isTauri()) {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("dictation_stop");
    } catch {
      /* already stopped */
    }
  }
  webRec?.stop();
  webRec = null;
  // Let queued utterances finish before unsubscribing.
  await queue;
  cleanup();
  showLivePreview("");
  setDictation({ status: "off", partial: "", level: 0, speaking: false, warning: null });
}

function enqueueFinal(f: FinalEvent): void {
  queue = queue
    .then(() => handleFinal(f))
    .then(() => syncWhisperContext(0))
    .catch((e) => console.error("Dictation failed", e));
}


/**
 * Two-pass dictation: a quick draft is typed the moment the user pauses, then replaced with the
 * accurate model's text for the same sentence — wherever that sentence is by then.
 */
export async function handleFinal(f: FinalEvent): Promise<void> {
  const editor = getEditor();
  if (!editor) return;
  if (f.draft) {
    if (settled.has(f.id)) return;
    const s = getState().dictationSettings;
    const rules = runRules(f.text, { mode: s.mode, removeFillers: s.removeFillers, before: textBefore(editor, editor.state.selection.from) });
    // Commands wait for the accurate text, so a misheard word never triggers one.
    const ins = rules.kind === "text" && rules.actions.length ? execute(rules.actions, {}) : null;
    drafts.set(f.id, { ins: ins ? trackRange(ins) : null, transcript: f.text });
    return;
  }

  settled.add(f.id);
  const d = drafts.get(f.id);
  drafts.delete(f.id);
  if (!d || !d.ins) {
    // No draft on screen (single-model mode, or the draft was a command): handle normally.
    if (f.text) await processUtterance(f.text, { background: true });
    return;
  }
  untrackRange(d.ins);
  const onStop = () => void stopDictation();
  const ins = d.ins;
  if (!f.text) {
    replaceInsertion(ins, [], { onStop });
    return;
  }
  setDictation({ lastHeard: f.text });
  const s = getState().dictationSettings;
  // Even punctuation-only differences are applied: the accurate model punctuates better.
  const same = f.text.trim() === d.transcript.trim();
  const rules = same ? null : runRules(f.text, { mode: s.mode, removeFillers: s.removeFillers, before: textBefore(editor, ins.from) });
  let finalIns: Insertion | null = ins;
  if (rules && rules.kind === "command" && rules.confident) {
    replaceInsertion(ins, rules.actions, { onStop });
    return;
  }
  if (rules && rules.actions.length) {
    const replaced = replaceInsertion(ins, rules.actions, { onStop });
    finalIns = replaced ? getLastInsertion() : null;
  }
  // Instructions and self-corrections still go to the understanding model.
  const useModel = s.mode !== "verbatim" && (s.cloudEnabled || s.nluModel !== "none") && isTauri();
  if (useModel && needsUnderstanding(f.text) && finalIns) {
    const target = finalIns;
    refineLane = refineLane.then(() => refine(f.text, rules ? rules.actions : [{ type: "text", text: target.text }], target, target.from, onStop)).catch((err) => console.warn(err));
  }
}

function enqueue(text: string): void {
  queue = queue
    .then(() => processUtterance(text, { background: true }))
    .then(() => undefined)
    .catch((e) => console.error("Dictation failed", e));
}

/** Also used by the Test Console to run typed text through the full understanding pipeline. */
export async function processUtterance(transcript: string, opts: { background?: boolean } = {}): Promise<{ rules: Action[]; model: Action[] | null }> {
  const editor = getEditor();
  if (!editor) return { rules: [], model: null };
  const s = getState().dictationSettings;
  setDictation({ lastHeard: transcript });
  const before = textBefore(editor, editor.state.selection.from);
  const rules = runRules(transcript, { mode: s.mode, removeFillers: s.removeFillers, before });
  const onStop = () => void stopDictation();

  // Explicit commands run immediately and skip the model.
  if (rules.kind === "command" && rules.confident) {
    execute(rules.actions, { onStop });
    return { rules: rules.actions, model: null };
  }
  if (rules.kind === "empty") return { rules: [], model: null };

  // Show the rules version instantly; the model may refine it a moment later.
  const inserted = rules.actions.length ? execute(rules.actions, { onStop }) : null;
  const useModel = s.mode !== "verbatim" && (s.cloudEnabled || s.nluModel !== "none") && isTauri();
  if (!useModel) return { rules: rules.actions, model: null };
  if (opts.background) {
    // Live dictation: the text is already on screen. Only ask the model when the sentence
    // sounds like an instruction, and never make the next sentence wait for it.
    if (rules.kind !== "command" && !needsUnderstanding(transcript)) return { rules: rules.actions, model: null };
    const at = inserted ? inserted.from : editor.state.selection.from;
    refineLane = refineLane.then(() => refine(transcript, rules.actions, inserted, at, onStop)).catch((e) => console.warn(e));
    return { rules: rules.actions, model: null };
  }

  setDictation({ status: wantRunning ? "processing" : getState().dictation.status });
  try {
    const model = await understand(transcript, rules.actions, inserted ? inserted.from : editor.state.selection.from);
    if (model && model.length) {
      if (inserted) replaceInsertion(inserted, model, { onStop });
      else execute(model, { onStop });
    }
    return { rules: rules.actions, model };
  } catch (e) {
    console.warn("Language model unavailable; kept the rules result.", e);
    const msg = String((e as Error)?.message ?? e);
    if (/not downloaded|not found|no such file/i.test(msg)) {
      toast("The understanding model isn't downloaded yet. Open Dictation → Settings to download it.");
      setDictationSettings({ nluModel: "none" });
    }
    return { rules: rules.actions, model: null };
  } finally {
    if (wantRunning) setDictation({ status: "listening" });
  }
}

async function refine(transcript: string, draft: Action[], inserted: ReturnType<typeof execute>, at: number, onStop: () => void): Promise<void> {
  try {
    const model = await understand(transcript, draft, at);
    if (model && model.length) {
      if (inserted) replaceInsertion(inserted, model, { onStop });
      else execute(model, { onStop });
    }
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (/not downloaded|not found|no such file/i.test(msg)) {
      toast("The understanding model isn't downloaded yet. Open Dictation → Settings to download it.");
      setDictationSettings({ nluModel: "none" });
    }
  }
}

/** Starts the understanding model in the background so the first instruction isn't slow. */
async function warmUp(): Promise<void> {
  const s = getState().dictationSettings;
  if (s.mode === "verbatim" || s.nluModel === "none" || !isTauri()) return;
  const editor = getEditor();
  if (!editor) return;
  try {
    await understand("", [], editor.state.selection.from, true);
  } catch {
    /* reported when it is actually needed */
  }
}

async function understand(transcript: string, draft: Action[], at: number, warm = false): Promise<Action[] | null> {
  const editor = getEditor()!;
  const s = getState().dictationSettings;
  const sel = editor.state.selection;
  const req: NluRequest = {
    transcript,
    contextBefore: contextBefore(editor, at),
    selection: sel.empty ? "" : editor.state.doc.textBetween(sel.from, sel.to, "\n"),
    rulesDraft: draft.map((a) => (a.type === "text" ? a.text : a.type === "newParagraph" ? "\n\n" : a.type === "newLine" ? "\n" : "")).join(""),
    mode: s.mode,
    language: s.language,
    commands: voiceCommandCatalog(),
    localModel: s.nluModel,
    useCloud: warm ? false : s.cloudEnabled,
    warmUp: warm,
    cloudModel: s.cloudModel,
  };
  const { invoke } = await import("@tauri-apps/api/core");
  const raw = await invoke<string>("nlu_process", { request: req });
  const known = new Set(allCommands().map((c) => c.id));
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return sanitizeActions(parsed, known);
}

export function lastDictatedText(): string {
  return getLastInsertion()?.text ?? "";
}
