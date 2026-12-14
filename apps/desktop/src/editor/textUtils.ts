import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";

export type CaseMode = "upper" | "lower" | "sentence" | "title" | "toggle";

export function changeCase(text: string, mode: CaseMode): string {
  switch (mode) {
    case "upper":
      return text.toUpperCase();
    case "lower":
      return text.toLowerCase();
    case "toggle":
      return [...text].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");
    case "title":
      return text.toLowerCase().replace(/(^|[\s\-("“])(\p{L})/gu, (_m, p: string, c: string) => p + c.toUpperCase());
    case "sentence":
      return text.toLowerCase().replace(/(^\s*|[.!?]\s+)(\p{L})/gu, (_m, p: string, c: string) => p + c.toUpperCase());
  }
}

/** Replace text in the selection with a case-changed version, keeping marks (one text node at a time). */
export function applyCase(editor: Editor, mode: CaseMode): boolean {
  const { state } = editor;
  let { from, to } = state.selection;
  if (from === to) {
    const w = wordRangeAt(editor, from);
    if (!w) return false;
    ({ from, to } = w);
  }
  const tr = state.tr;
  // Convert one textblock at a time (sentence case needs the block's text as context),
  // then write the result back text node by text node so marks are preserved.
  // Case changes keep string length for nearly all scripts, so positions stay stable.
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    const bs = pos + 1;
    const s = Math.max(from, bs);
    const e = Math.min(to, bs + node.content.size);
    if (s >= e) return false;
    const converted = changeCase(state.doc.textBetween(s, e, undefined, "￼"), mode);
    let i = 0;
    node.forEach((child, off) => {
      const cs = bs + off;
      const a = Math.max(s, cs);
      const b = Math.min(e, cs + child.nodeSize);
      if (a >= b) return;
      const piece = converted.slice(i, i + (b - a));
      i += b - a;
      if (child.isText && piece && piece !== child.text!.slice(a - cs, b - cs)) {
        tr.replaceWith(tr.mapping.map(a), tr.mapping.map(b), state.schema.text(piece, child.marks));
      }
    });
    return false;
  });
  tr.setSelection(TextSelection.create(tr.doc, from, to));
  editor.view.dispatch(tr);
  return true;
}

export function wordRangeAt(editor: Editor, pos: number): { from: number; to: number } | null {
  const $pos = editor.state.doc.resolve(pos);
  const parent = $pos.parent;
  if (!parent.isTextblock) return null;
  const text = parent.textBetween(0, parent.content.size, undefined, "￼");
  const off = $pos.parentOffset;
  let s = off;
  let e = off;
  while (s > 0 && /[\p{L}\p{N}'’_-]/u.test(text[s - 1])) s--;
  while (e < text.length && /[\p{L}\p{N}'’_-]/u.test(text[e])) e++;
  if (s === e) return null;
  const base = $pos.start();
  return { from: base + s, to: base + e };
}

export type TargetUnit = "selection" | "word" | "sentence" | "paragraph" | "all";

/**
 * Range of "the last word/sentence/paragraph" before the cursor, as dictation commands need
 * ("bold the last sentence"). With an active selection, "that" means the selection.
 */
export function targetRange(editor: Editor, unit: TargetUnit, anchor?: number): { from: number; to: number } | null {
  const { state } = editor;
  const sel = state.selection;
  if (unit === "selection") {
    return sel.empty ? null : { from: sel.from, to: sel.to };
  }
  if (unit === "all") return { from: 0, to: state.doc.content.size };
  const pos = anchor ?? sel.from;
  const $pos = state.doc.resolve(pos);
  // If the cursor sits at the start of an empty paragraph, look at the previous textblock.
  let block = $pos.parent;
  let start = $pos.start();
  let off = $pos.parentOffset;
  if (block.isTextblock && off === 0 && $pos.depth > 0) {
    const before = state.doc.resolve(Math.max(0, $pos.before()));
    const prev = before.nodeBefore;
    if (prev && prev.isTextblock) {
      block = prev;
      start = $pos.before() - prev.nodeSize + 1;
      off = prev.content.size;
    }
  }
  if (!block.isTextblock) return null;
  const text = block.textBetween(0, off, undefined, "￼");
  if (unit === "paragraph") return block.content.size ? { from: start, to: start + block.content.size } : null;
  const trimmedEnd = text.replace(/\s+$/u, "").length;
  if (trimmedEnd === 0) return null;
  if (unit === "word") {
    const m = /[\p{L}\p{N}'’_-]+[^\p{L}\p{N}\s]*$/u.exec(text.slice(0, trimmedEnd));
    if (!m) return null;
    const ws = m.index;
    const wordOnly = /[\p{L}\p{N}'’_-]+/u.exec(m[0])!;
    return { from: start + ws, to: start + ws + wordOnly[0].length };
  }
  // sentence: from after the previous terminator to the end (including its own terminator)
  const body = text.slice(0, trimmedEnd);
  const withoutFinal = body.replace(/[.!?…]+["”’)]*$/u, "");
  const lastTerm = Math.max(withoutFinal.lastIndexOf(". "), withoutFinal.lastIndexOf("? "), withoutFinal.lastIndexOf("! "));
  let s = lastTerm >= 0 ? lastTerm + 2 : 0;
  while (s < trimmedEnd && /\s/u.test(body[s])) s++;
  return { from: start + s, to: start + trimmedEnd };
}

/** The text immediately before a position in its textblock, for capitalization/spacing decisions. */
export function textBefore(editor: Editor, pos: number, max = 200): string {
  const $pos = editor.state.doc.resolve(pos);
  if (!$pos.parent.isTextblock) return "";
  const t = $pos.parent.textBetween(0, $pos.parentOffset, undefined, "￼");
  return t.slice(-max);
}

/** Plain-text context around the cursor for the language model (previous ~N chars). */
export function contextBefore(editor: Editor, pos: number, max = 1200): string {
  return editor.state.doc.textBetween(Math.max(0, pos - max * 2), pos, "\n", " ").slice(-max);
}
