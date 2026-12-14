import type { JSONContent } from "@tiptap/core";
import { EditorState } from "@tiptap/pm/state";
import { marked } from "marked";
import TurndownService from "turndown";
import { getEditor } from "../commands/registry";
import type { CommentItem, PageSetup } from "../state/store";
import { defaultPageSetup, getState, setState, toast } from "../state/store";
import { exportDocx } from "./docxExport";
import { importDocx } from "./docxImport";
import { baseName, extOf, isTauri, pickOpenFile, pickSavePath, readPath, writePath } from "./io";
import type { FileFilter } from "./io";

/** Native lossless format: JSON document + page setup + comments. */
interface DictxFile {
  format: "dictator";
  version: 1;
  doc: JSONContent;
  pageSetup: PageSetup;
  comments: CommentItem[];
  meta: { title: string; author: string; created: string; modified: string };
}

const SAVE_FILTERS: FileFilter[] = [
  { name: "Dictator Document (lossless)", extensions: ["dictx"] },
  { name: "Word Document", extensions: ["docx"] },
  { name: "Web Page", extensions: ["html"] },
  { name: "Markdown", extensions: ["md"] },
  { name: "Plain Text", extensions: ["txt"] },
];

const td = new TurndownService({ headingStyle: "atx", bulletListMarker: "-", codeBlockStyle: "fenced" });

function stripExt(name: string): string {
  return name.replace(/\.[^.]+$/, "");
}

function textToDoc(text: string): JSONContent {
  const paras = text.replace(/\r\n?/g, "\n").split("\n");
  return {
    type: "doc",
    content: paras.map((p) => (p ? { type: "paragraph", content: [{ type: "text", text: p }] } : { type: "paragraph" })),
  };
}

function loadInto(
  content: JSONContent | string,
  opts: { name: string; path: string | null; pageSetup?: PageSetup; comments?: CommentItem[]; dirty?: boolean },
) {
  const editor = getEditor();
  if (!editor) return;
  editor.commands.clearSearch();
  editor.chain().setContent(content, { emitUpdate: false }).setTextSelection(1).run();
  // A freshly opened document starts a new undo history.
  const { state, view } = editor;
  view.updateState(EditorState.create({ doc: state.doc, plugins: state.plugins, selection: state.selection }));
  setState((s) => ({
    fileName: opts.name,
    filePath: opts.path,
    pageSetup: opts.pageSetup ?? { ...defaultPageSetup },
    comments: opts.comments ?? [],
    dirty: !!opts.dirty,
    backstage: false,
    recentFiles: opts.path ? [opts.path, ...s.recentFiles.filter((p) => p !== opts.path)].slice(0, 12) : s.recentFiles,
  }));
  editor.commands.focus("start");
}

export function confirmDiscard(): boolean {
  if (!getState().dirty) return true;
  return window.confirm(`Discard unsaved changes to "${getState().fileName}"?`);
}

export function newDocument(content?: JSONContent | string, name = "Document1"): void {
  if (!confirmDiscard()) return;
  loadInto(content ?? "", { name, path: null });
  clearRecovery();
}

export async function openFile(path?: string): Promise<void> {
  if (!confirmDiscard()) return;
  try {
    const f = path ? await readPath(path) : await pickOpenFile();
    if (!f) return;
    await openBytes(f.name, f.path, f.bytes);
  } catch (e) {
    toast(`Could not open the file: ${(e as Error).message}`);
    console.error(e);
  }
}

export async function openBytes(name: string, path: string | null, bytes: Uint8Array): Promise<void> {
  const ext = extOf(name);
  const title = stripExt(name);
  const text = () => new TextDecoder().decode(bytes);
  switch (ext) {
    case "dictx": {
      const f = JSON.parse(text()) as DictxFile;
      if (f.format !== "dictator") throw new Error("Not a Dictator document");
      loadInto(f.doc, { name: title, path, pageSetup: f.pageSetup, comments: f.comments });
      break;
    }
    case "docx": {
      try {
        const r = importDocx(bytes);
        loadInto(r.doc, { name: title, path, pageSetup: r.pageSetup, comments: r.comments });
      } catch (e) {
        console.warn("Native DOCX import failed, falling back to Mammoth", e);
        const mammoth = await import("mammoth");
        const { value } = await mammoth.convertToHtml({ arrayBuffer: bytes.slice().buffer as ArrayBuffer });
        loadInto(value, { name: title, path });
        toast("Opened with reduced formatting (fallback importer).");
      }
      break;
    }
    case "html":
    case "htm": {
      const doc = new DOMParser().parseFromString(text(), "text/html");
      loadInto(doc.body.innerHTML, { name: title, path });
      break;
    }
    case "md":
    case "markdown":
      loadInto(await marked.parse(text(), { gfm: true }), { name: title, path });
      break;
    case "txt":
      loadInto(textToDoc(text()), { name: title, path });
      break;
    case "odt":
    case "rtf":
    case "doc":
    case "wpd":
    case "pages": {
      if (!isTauri()) throw new Error(`.${ext} files need the desktop app (they are converted with LibreOffice).`);
      const { invoke } = await import("@tauri-apps/api/core");
      const converted = await invoke<number[] | ArrayBuffer>("convert_with_libreoffice", { path, to: "docx" });
      const r = importDocx(converted instanceof ArrayBuffer ? new Uint8Array(converted) : Uint8Array.from(converted));
      // Keep the original path out of "Save" so we never overwrite a legacy file with DOCX bytes.
      loadInto(r.doc, { name: title, path: null, pageSetup: r.pageSetup, comments: r.comments, dirty: true });
      toast(`Converted from .${ext}. Use Save As to keep your changes.`);
      break;
    }
    default:
      throw new Error(`Unsupported file type: .${ext || "?"}`);
  }
}

export async function serialize(ext: string): Promise<{ bytes: Uint8Array; mime: string }> {
  const editor = getEditor()!;
  const s = getState();
  const enc = (t: string) => new TextEncoder().encode(t);
  switch (ext) {
    case "dictx": {
      const f: DictxFile = {
        format: "dictator",
        version: 1,
        doc: editor.getJSON(),
        pageSetup: s.pageSetup,
        comments: s.comments,
        meta: { title: s.fileName, author: s.author, created: new Date().toISOString(), modified: new Date().toISOString() },
      };
      return { bytes: enc(JSON.stringify(f)), mime: "application/json" };
    }
    case "docx":
      return {
        bytes: await exportDocx(editor.getJSON(), { pageSetup: s.pageSetup, comments: s.comments, title: s.fileName, author: s.author }),
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      };
    case "html":
    case "htm":
      return { bytes: enc(standaloneHtml(editor.getHTML(), s.fileName)), mime: "text/html" };
    case "md":
      return { bytes: enc(td.turndown(editor.getHTML())), mime: "text/markdown" };
    case "txt":
      return { bytes: enc(editor.getText({ blockSeparator: "\n\n" })), mime: "text/plain" };
    default:
      throw new Error(`Cannot save as .${ext}`);
  }
}

function standaloneHtml(body: string, title: string): string {
  const esc = title.replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]!);
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${esc}</title>
<style>body{font:11pt/1.4 Calibri,Carlito,sans-serif;max-width:7in;margin:1in auto;color:#1a1a1a}
h1,h2,h3{color:#2f5496;font-weight:normal}table{border-collapse:collapse}td,th{border:1px solid #999;padding:3px 6px}
blockquote{border-left:3px solid #b4c6e7;margin-left:.5in;padding-left:10pt;font-style:italic}
.page-break{break-after:page}</style></head><body>
${body}
</body></html>`;
}

const SAVABLE = new Set(["dictx", "docx", "html", "htm", "md", "txt"]);

export async function saveDocument(saveAs = false, forcedExt?: string): Promise<boolean> {
  const s = getState();
  let path = s.filePath;
  const curExt = path ? extOf(path) : "";
  if (saveAs || !path || !SAVABLE.has(curExt) || forcedExt) {
    const ext = forcedExt ?? "dictx";
    const filters = forcedExt ? SAVE_FILTERS.filter((f) => f.extensions.includes(forcedExt)) : SAVE_FILTERS;
    const chosen = await pickSavePath(`${stripExt(s.fileName)}.${ext}`, filters);
    if (!chosen) return false;
    path = extOf(chosen) ? chosen : `${chosen}.${ext}`;
  }
  try {
    const ext = extOf(path!);
    const { bytes, mime } = await serialize(ext);
    await writePath(path!, bytes, mime);
    const tauri = isTauri();
    setState((st) => ({
      // Exports to lossy formats don't change which file the document "is".
      filePath: tauri && !forcedExt ? path : st.filePath,
      fileName: forcedExt ? st.fileName : stripExt(baseName(path!)),
      dirty: forcedExt ? st.dirty : false,
      recentFiles: tauri ? [path!, ...st.recentFiles.filter((p) => p !== path)].slice(0, 12) : st.recentFiles,
    }));
    if (!forcedExt) clearRecovery();
    toast(tauri ? `Saved ${baseName(path!)}` : `Downloaded ${baseName(path!)}`);
    return true;
  } catch (e) {
    toast(`Save failed: ${(e as Error).message}`);
    console.error(e);
    return false;
  }
}

export function printDocument(): void {
  const s = getState();
  // Running header/footer text for print (page numbers are not available to CSS print, so tokens are dropped).
  const strip = (t: string) =>
    t
      .replace(/\{TITLE\}/g, s.fileName)
      .replace(/\{DATE\}/g, new Date().toLocaleDateString())
      .replace(/(Page )?\{PAGE\}( of \{PAGES\})?/g, "")
      .replace(/\{PAGES\}/g, "")
      .trim();
  const style = document.createElement("style");
  const ps = s.pageSetup;
  const size = ps.size === "a4" ? "A4" : ps.size === "a5" ? "A5" : ps.size === "a3" ? "A3" : ps.size === "legal" ? "legal" : "letter";
  style.textContent = `@page { size: ${size} ${ps.orientation}; margin: ${ps.margins.top}in ${ps.margins.right}in ${ps.margins.bottom}in ${ps.margins.left}in; }`;
  document.head.appendChild(style);
  const h = document.querySelector<HTMLElement>(".print-running-header");
  const f = document.querySelector<HTMLElement>(".print-running-footer");
  if (h) h.textContent = strip(ps.header);
  if (f) f.textContent = strip(ps.footer);
  window.print();
  window.setTimeout(() => style.remove(), 1000);
}

/* ---------------- Autosave / crash recovery ---------------- */

const RECOVERY_KEY = "dictator.recovery.v1";

export interface RecoveryData {
  savedAt: string;
  fileName: string;
  filePath: string | null;
  doc: JSONContent;
  pageSetup: PageSetup;
  comments: CommentItem[];
}

export function writeRecovery(): void {
  const editor = getEditor();
  const s = getState();
  if (!editor || !s.dirty) return;
  const data: RecoveryData = {
    savedAt: new Date().toISOString(),
    fileName: s.fileName,
    filePath: s.filePath,
    doc: editor.getJSON(),
    pageSetup: s.pageSetup,
    comments: s.comments,
  };
  try {
    localStorage.setItem(RECOVERY_KEY, JSON.stringify(data));
  } catch {
    /* quota exceeded (very large images); recovery is best-effort */
  }
}

export function readRecovery(): RecoveryData | null {
  try {
    const raw = localStorage.getItem(RECOVERY_KEY);
    return raw ? (JSON.parse(raw) as RecoveryData) : null;
  } catch {
    return null;
  }
}

export function clearRecovery(): void {
  localStorage.removeItem(RECOVERY_KEY);
}

export function restoreRecovery(r: RecoveryData): void {
  loadInto(r.doc, { name: r.fileName, path: r.filePath, pageSetup: r.pageSetup, comments: r.comments, dirty: true });
  clearRecovery();
  toast("Recovered your unsaved document.");
}
