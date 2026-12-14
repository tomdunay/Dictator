import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { getCommand, getEditor, runCommand } from "../commands/registry";
import { buildRegex, findMatches } from "../editor/extensions/SearchReplace";
import { targetRange } from "../editor/textUtils";
import type { TargetUnit } from "../editor/textUtils";
import { getState, setDictationSettings, toast } from "../state/store";
import type { Action, Target } from "./actions";

export interface Insertion {
  from: number;
  to: number;
  text: string;
}

let lastInsertion: Insertion | null = null;

export function getLastInsertion(): Insertion | null {
  return lastInsertion;
}

/** Ranges kept up to date as the document changes (e.g. drafts awaiting their accurate text). */
const tracked = new Set<Insertion>();

/** Follow a range through later edits; the returned object is updated in place. */
export function trackRange(ins: Insertion): Insertion {
  const live = { ...ins };
  tracked.add(live);
  return live;
}

export function untrackRange(ins: Insertion): void {
  tracked.delete(ins);
}

/** Keep the last-dictation range (and tracked ranges) valid while the document changes. */
export function trackInsertion(editor: Editor): () => void {
  const onTr = ({ transaction }: { transaction: import("@tiptap/pm/state").Transaction }) => {
    if (!transaction.docChanged) return;
    for (const r of tracked) {
      r.from = transaction.mapping.map(r.from, 1);
      r.to = Math.max(r.from, transaction.mapping.map(r.to, -1));
    }
    if (!lastInsertion) return;
    const from = transaction.mapping.map(lastInsertion.from, 1);
    const to = transaction.mapping.map(lastInsertion.to, -1);
    lastInsertion = to > from ? { ...lastInsertion, from, to } : null;
  };
  editor.on("transaction", onTr);
  return () => editor.off("transaction", onTr);
}

const UNIT: Record<Target, TargetUnit> = {
  selection: "selection",
  last_word: "word",
  last_sentence: "sentence",
  last_paragraph: "paragraph",
  all: "all",
};

function resolveTarget(editor: Editor, t: Target): { from: number; to: number } | null {
  if (t === "selection") {
    const sel = editor.state.selection;
    if (!sel.empty) return { from: sel.from, to: sel.to };
    // "bold that" right after dictating means the text just dictated.
    if (lastInsertion) {
      const text = lastInsertion.text.replace(/^\s+/, "");
      const lead = lastInsertion.text.length - text.length;
      return { from: lastInsertion.from + lead, to: lastInsertion.to };
    }
    return targetRange(editor, "sentence");
  }
  return targetRange(editor, UNIT[t]);
}

function confirmVoice(message: string): boolean {
  if (!getState().dictationSettings.confirmDestructive) return true;
  return window.confirm(message);
}

export interface ExecuteOptions {
  /** Stop dictation (handled by the controller). */
  onStop?: () => void;
}

/** Apply actions to the document. Returns the inserted text range (for later polishing), if any. */
export function execute(actions: Action[], opts: ExecuteOptions = {}): Insertion | null {
  const editor = getEditor();
  if (!editor || actions.length === 0) return null;
  let insStart: number | null = null;
  let insText = "";

  const beginInsert = () => {
    if (insStart == null) insStart = editor.state.selection.from;
  };

  for (const a of actions) {
    switch (a.type) {
      case "text": {
        if (!a.text) break;
        beginInsert();
        const { from, to } = editor.state.selection;
        // insertText keeps the current/stored marks, so dictation continues the formatting at the cursor.
        editor.view.dispatch(editor.state.tr.insertText(a.text, from, to).scrollIntoView());
        insText += a.text;
        break;
      }
      case "newParagraph":
        beginInsert();
        editor.commands.keyboardShortcut("Enter");
        insText += "\n";
        break;
      case "newLine":
        beginInsert();
        editor.commands.setHardBreak();
        insText += "\n";
        break;
      case "command": {
        const cmd = getCommand(a.command);
        if (!cmd) break;
        if (cmd.destructive && !confirmVoice(`Run "${cmd.label}"?`)) break;
        const before = editor.state.selection;
        const storedMarks = editor.state.storedMarks ?? before.$from.marks();
        let moved = false;
        if (cmd.takesTarget) {
          const r = resolveTarget(editor, a.target ?? "selection");
          if (r && (r.from !== before.from || r.to !== before.to)) {
            editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, r.from, r.to)));
            moved = true;
          }
        }
        runCommand(a.command, a.args);
        if (moved && before.empty) {
          // Put the cursor back where dictation continues, without carrying the new formatting forward.
          const pos = Math.min(before.from, editor.state.doc.content.size);
          editor.view.dispatch(
            editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)).setStoredMarks(storedMarks),
          );
        }
        lastInsertion = null;
        break;
      }
      case "replace": {
        const re = buildRegex({ query: a.find, caseSensitive: false, wholeWord: true, regex: false });
        if (!re) break;
        const matches = findMatches(editor.state.doc, re);
        if (matches.length === 0) {
          toast(`Couldn't find "${a.find}"`);
          break;
        }
        if (a.all && matches.length > 1 && !confirmVoice(`Replace ${matches.length} occurrences of "${a.find}" with "${a.replace}"?`)) break;
        const cursor = editor.state.selection.from;
        // Without "everywhere": the nearest occurrence before the cursor (what you just said), else the first.
        const targets = a.all ? matches : [[...matches].reverse().find((m) => m.to <= cursor) ?? matches[0]];
        const tr = editor.state.tr;
        for (const m of [...targets].sort((x, y) => y.from - x.from)) {
          const orig = editor.state.doc.textBetween(m.from, m.to);
          // Keep the original capitalization style.
          const rep =
            orig === orig.toUpperCase() && orig.length > 1
              ? a.replace.toUpperCase()
              : /^\p{Lu}/u.test(orig)
                ? a.replace.charAt(0).toUpperCase() + a.replace.slice(1)
                : a.replace;
          tr.insertText(rep, m.from, m.to);
        }
        editor.view.dispatch(tr);
        toast(a.all ? `Replaced ${targets.length} occurrence(s)` : `Replaced "${a.find}"`);
        break;
      }
      case "select": {
        const r = resolveTarget(editor, a.target);
        if (r) editor.chain().focus().setTextSelection(r).run();
        break;
      }
      case "delete": {
        const r = resolveTarget(editor, a.target);
        if (!r) break;
        if ((a.target === "all" || a.target === "last_paragraph") && !confirmVoice("Delete this text?")) break;
        editor.chain().focus().deleteRange(r).run();
        lastInsertion = null;
        break;
      }
      case "undoDictation": {
        const li = lastInsertion;
        if (li && editor.state.doc.textBetween(li.from, li.to, "\n") === li.text) {
          editor.chain().focus().deleteRange({ from: li.from, to: li.to }).run();
          lastInsertion = null;
        } else editor.commands.undo();
        break;
      }
      case "stop":
        opts.onStop?.();
        break;
      case "mode":
        setDictationSettings({ mode: a.mode });
        toast(`Dictation mode: ${a.mode}`);
        break;
      case "cursor":
        editor.commands.focus(a.to === "start" ? "start" : "end");
        break;
    }
  }
  if (insStart != null) {
    const end = editor.state.selection.from;
    lastInsertion = { from: insStart, to: end, text: editor.state.doc.textBetween(insStart, end, "\n") };
    return lastInsertion;
  }
  return null;
}

/**
 * Swap text the rules engine inserted for the language model's improved version, but only if
 * the user hasn't touched that text in the meantime.
 */
export function replaceInsertion(ins: Insertion, actions: Action[], opts: ExecuteOptions = {}): boolean {
  const editor = getEditor();
  if (!editor) return false;
  const current = editor.state.doc.textBetween(ins.from, ins.to, "\n");
  if (current !== ins.text) return false;
  const onlyText = actions.every((a) => a.type === "text");
  const newText = onlyText ? actions.map((a) => (a.type === "text" ? a.text : "")).join("") : null;
  if (newText === ins.text) return true;
  const sel = editor.state.selection;
  const cursorAtEnd = sel.empty && sel.from === ins.to;
  if (onlyText && newText != null && !ins.text.includes("\n")) {
    const tr = editor.state.tr.insertText(newText, ins.from, ins.to);
    if (cursorAtEnd) tr.setSelection(TextSelection.create(tr.doc, ins.from + newText.length));
    editor.view.dispatch(tr);
    lastInsertion = { from: ins.from, to: ins.from + newText.length, text: newText };
    return true;
  }
  const tr = editor.state.tr.delete(ins.from, ins.to);
  tr.setSelection(TextSelection.create(tr.doc, Math.min(ins.from, tr.doc.content.size)));
  editor.view.dispatch(tr);
  execute(actions, opts);
  return true;
}
