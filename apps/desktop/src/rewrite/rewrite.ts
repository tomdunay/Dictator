import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { useSyncExternalStore } from "react";
import { getEditor } from "../commands/registry";
import { trackRange, untrackRange } from "../dictation/executor";
import type { Insertion } from "../dictation/executor";
import { isTauri } from "../files/io";
import { getState, toast } from "../state/store";
import { ALL_STYLES } from "./tones";
import type { Tone } from "./tones";

/** State of the rewrite panel (one rewrite at a time). */
export interface RewriteState {
  open: boolean;
  tone: Tone | null;
  status: "idle" | "running" | "done" | "error";
  original: string;
  result: string;
  error: string;
  engine: string;
}

const initial: RewriteState = { open: false, tone: null, status: "idle", original: "", result: "", error: "", engine: "" };
let state: RewriteState = initial;
const listeners = new Set<() => void>();
let target: Insertion | null = null;
let seq = 0;
let currentId = 0;
let unlistenDelta: (() => void) | null = null;

function set(patch: Partial<RewriteState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function useRewrite(): RewriteState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** The text a rewrite acts on: the selection, or the paragraph at `pos` when nothing is selected. */
export function rewriteRange(editor: Editor, pos?: number): { from: number; to: number } | null {
  const sel = editor.state.selection;
  if (!sel.empty) return { from: sel.from, to: sel.to };
  const $p = editor.state.doc.resolve(pos ?? sel.from);
  if (!$p.parent.isTextblock || $p.parent.textContent.trim() === "") return null;
  return { from: $p.start(), to: $p.end() };
}

function engineLabel(): string {
  const s = getState().dictationSettings;
  if (s.cloudEnabled) return "Claude (cloud)";
  if (s.nluModel === "qwen3-4b") return "Qwen3 4B (on this computer)";
  if (s.nluModel === "qwen3-1.7b") return "Qwen3 1.7B (on this computer)";
  return "";
}

/** Rewrite the selection (or the paragraph at `pos`) in the given style. */
export async function startRewrite(toneId: string, pos?: number, custom?: string): Promise<void> {
  const editor = getEditor();
  if (!editor) return;
  const tone: Tone | undefined =
    toneId === "custom" ? { id: "custom", label: "Custom", hint: "", instruction: custom ?? "" } : ALL_STYLES.find((t) => t.id === toneId);
  if (!tone || !tone.instruction.trim()) return;

  // Keep the same text when re-running with another style.
  if (!target || !state.open) {
    const range = rewriteRange(editor, pos);
    if (!range) {
      toast("Select some text (or right-click in a paragraph) to rewrite it.");
      return;
    }
    if (target) untrackRange(target);
    const text = editor.state.doc.textBetween(range.from, range.to, "\n\n");
    target = trackRange({ from: range.from, to: range.to, text });
    // Show what will be rewritten.
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, range.from, range.to)));
  }
  const original = target.text;

  if (!isTauri()) {
    set({ open: true, tone, status: "error", original, result: "", error: "Rewriting needs the Dictator desktop app (it uses the language model on this computer)." });
    return;
  }
  const s = getState().dictationSettings;
  const id = ++seq;
  currentId = id;
  set({ open: true, tone, status: "running", original, result: "", error: "", engine: engineLabel() });

  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  if (!unlistenDelta) {
    unlistenDelta = await listen<{ id: number; text: string }>("rewrite://delta", (e) => {
      if (e.payload.id === currentId && state.status === "running") set({ result: e.payload.text });
    });
  }
  try {
    const result = await invoke<string>("rewrite_text", {
      request: {
        id,
        text: original,
        instruction: tone.instruction,
        localModel: s.nluModel,
        useCloud: s.cloudEnabled,
        cloudModel: s.cloudModel,
      },
    });
    if (id !== currentId) return;
    set({ status: "done", result });
  } catch (e) {
    if (id !== currentId) return;
    const msg = String((e as Error)?.message ?? e);
    if (msg === "cancelled") return;
    set({ status: "error", error: msg });
  }
}

function paragraphsOf(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").trim())
    .filter(Boolean);
}

function stillThere(editor: Editor): boolean {
  return !!target && editor.state.doc.textBetween(target.from, target.to, "\n\n") === target.text;
}

/** Put the rewritten text in place of the original. Undo (Ctrl+Z) restores it. */
export function acceptRewrite(mode: "replace" | "below"): void {
  const editor = getEditor();
  if (!editor || !target || !state.result.trim()) return;
  const paras = paragraphsOf(state.result);
  if (!paras.length) return;
  const { from, to } = target;
  if (mode === "replace") {
    if (!stillThere(editor)) {
      toast("The original text changed while rewriting, so the new version was added below it instead.");
      mode = "below";
    }
  }
  if (mode === "replace") {
    const before = editor.state.doc.content.size;
    if (paras.length === 1) {
      editor.view.dispatch(editor.state.tr.insertText(paras[0], from, to));
    } else {
      editor.chain().insertContentAt({ from, to }, paras.map((p) => ({ type: "paragraph", content: [{ type: "text", text: p }] }))).run();
    }
    const end = Math.min(to + (editor.state.doc.content.size - before), editor.state.doc.content.size);
    try {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, end)).scrollIntoView());
    } catch {
      /* selection outside text: leave it */
    }
  } else {
    const $to = editor.state.doc.resolve(Math.min(to, editor.state.doc.content.size));
    const after = $to.depth > 0 ? $to.after($to.depth) : to;
    editor.chain().insertContentAt(after, paras.map((p) => ({ type: "paragraph", content: [{ type: "text", text: p }] }))).run();
  }
  editor.commands.focus();
  closeRewrite();
}

export async function closeRewrite(): Promise<void> {
  const running = state.status === "running";
  currentId = 0;
  if (target) untrackRange(target);
  target = null;
  set(initial);
  if (running && isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("rewrite_cancel").catch(() => undefined);
  }
}

/** Open the panel ready for a style the user types in. */
export function openCustomRewrite(pos?: number): void {
  const editor = getEditor();
  if (!editor) return;
  const range = rewriteRange(editor, pos);
  if (!range) {
    toast("Select some text (or right-click in a paragraph) to rewrite it.");
    return;
  }
  if (target) untrackRange(target);
  const text = editor.state.doc.textBetween(range.from, range.to, "\n\n");
  target = trackRange({ from: range.from, to: range.to, text });
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, range.from, range.to)));
  set({ ...initial, open: true, original: text, engine: engineLabel() });
}
