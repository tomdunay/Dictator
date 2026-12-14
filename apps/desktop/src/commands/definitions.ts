import {
  AArrowDown,
  AArrowUp,
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Baseline,
  BetweenHorizontalEnd,
  BetweenHorizontalStart,
  BetweenVerticalEnd,
  BetweenVerticalStart,
  Bold,
  BookOpen,
  CalendarClock,
  CaseSensitive,
  ClipboardPaste,
  Code,
  Contrast,
  Copy,
  Eraser,
  FileDown,
  FilePlus2,
  FileText,
  Focus,
  FolderOpen,
  Globe,
  Hash,
  Heading1,
  Heading2,
  Heading3,
  Highlighter,
  ImagePlus,
  IndentDecrease,
  IndentIncrease,
  Info,
  Italic,
  Keyboard,
  Link,
  List,
  ListOrdered,
  ListTodo,
  ListTree,
  MessageSquarePlus,
  MessagesSquare,
  Mic,
  Minus,
  Moon,
  Omega,
  PaintBucket,
  Paintbrush,
  PanelLeft,
  Pilcrow,
  Printer,
  Quote,
  Redo2,
  Replace,
  Ruler,
  Save,
  Scissors,
  Search,
  SeparatorHorizontal,
  Settings,
  SpellCheck,
  Strikethrough,
  Subscript,
  Sun,
  Superscript,
  Table,
  TableCellsMerge,
  TableCellsSplit,
  Trash2,
  Type,
  Underline,
  Undo2,
  Volume2,
  ZoomIn,
  ZoomOut,
  Columns2,
  RectangleVertical,
  RectangleHorizontal,
  FlaskConical,
  Rows3,
  Command as CommandIcon,
  Wand2,
} from "lucide-react";
import type { Command } from "./registry";
import { ed, getEditor, register } from "./registry";
import { getState, setState, toast } from "../state/store";
import type { DialogId, PaperSizeId, Theme, PageMode, ViewMode, DictationMode } from "../state/store";
import { applyCase, wordRangeAt } from "../editor/textUtils";
import type { CaseMode } from "../editor/textUtils";
import { newDocument, openFile, printDocument, saveDocument } from "../files/documents";
import { pickImage } from "../files/io";
import { toggleDictation } from "../dictation/controller";
import { ALL_STYLES } from "../rewrite/tones";
import { openCustomRewrite, startRewrite } from "../rewrite/rewrite";

const FONT_SIZES = [8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72];

export function currentFontSizePt(): number {
  const s = getEditor()?.getAttributes("textStyle").fontSize as string | undefined;
  if (!s) return 11;
  const n = parseFloat(s);
  return s.endsWith("px") ? n * 0.75 : n;
}

const dialog = (d: DialogId) => () => setState({ dialog: d });
const active = (name: string, attrs?: Record<string, unknown>) => () => !!getEditor()?.isActive(name, attrs);
const inTable = () => !!getEditor()?.isActive("table");

function setZoom(z: number) {
  setState({ zoom: Math.min(5, Math.max(0.1, Math.round(z * 100) / 100)) });
}

function ensureWordSelected(): void {
  const e = ed();
  if (e.state.selection.empty) {
    const r = wordRangeAt(e, e.state.selection.from);
    if (r) e.commands.setTextSelection(r);
  }
}

export function addComment(): void {
  const e = ed();
  ensureWordSelected();
  const { from, to, empty } = e.state.selection;
  if (empty) {
    toast("Select some text to comment on.");
    return;
  }
  const id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  e.chain().focus().setComment(id).run();
  const quote = e.state.doc.textBetween(from, to, " ").slice(0, 120);
  const s = getState();
  setState({
    comments: [...s.comments, { id, author: s.author, date: new Date().toISOString(), text: "", quote, resolved: false, replies: [] }],
    showComments: true,
    dirty: true,
  });
  window.setTimeout(() => document.querySelector<HTMLTextAreaElement>(`[data-comment-input="${id}"]`)?.focus(), 50);
}

let speaking = false;
function readAloud(): void {
  const e = ed();
  if (!("speechSynthesis" in window)) {
    toast("Read Aloud isn't available on this system.");
    return;
  }
  if (speaking) {
    window.speechSynthesis.cancel();
    speaking = false;
    return;
  }
  const { from, to, empty } = e.state.selection;
  const text = empty
    ? e.state.doc.textBetween(from, e.state.doc.content.size, "\n")
    : e.state.doc.textBetween(from, to, "\n");
  if (!text.trim()) {
    toast("Nothing to read. Place the cursor before some text or select it.");
    return;
  }
  const u = new SpeechSynthesisUtterance(text);
  u.onend = () => (speaking = false);
  speaking = true;
  window.speechSynthesis.speak(u);
}

async function paste(plain: boolean) {
  const e = ed();
  try {
    if (!plain && navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      for (const it of items) {
        if (it.types.includes("text/html")) {
          const html = await (await it.getType("text/html")).text();
          e.chain().focus().insertContent(html).run();
          return;
        }
        const img = it.types.find((t) => t.startsWith("image/"));
        if (img) {
          const blob = await it.getType(img);
          const url = await new Promise<string>((res) => {
            const r = new FileReader();
            r.onload = () => res(r.result as string);
            r.readAsDataURL(blob);
          });
          e.chain().focus().setImage({ src: url }).run();
          return;
        }
      }
    }
    const text = await navigator.clipboard.readText();
    const { from, to } = e.state.selection;
    e.view.dispatch(e.state.tr.insertText(text, from, to));
    e.commands.focus();
  } catch {
    toast(`Use ${navigator.platform.includes("Mac") ? "⌘" : "Ctrl"}+V to paste (clipboard access was blocked).`);
  }
}

function capturePainter(sticky: boolean) {
  const e = ed();
  if (getState().formatPainter) {
    setState({ formatPainter: null });
    return;
  }
  const $from = e.state.selection.$from;
  const marks: Record<string, Record<string, unknown> | null> = {};
  for (const m of e.state.storedMarks ?? $from.marks()) {
    if (m.type.name !== "comment" && m.type.name !== "link") marks[m.type.name] = m.attrs;
  }
  setState({ formatPainter: { marks, sticky } });
  toast(sticky ? "Format Painter locked on. Click it again to stop." : "Select text to apply the formatting.");
}

function marginPreset(preset: string) {
  const presets: Record<string, { top: number; right: number; bottom: number; left: number }> = {
    normal: { top: 1, right: 1, bottom: 1, left: 1 },
    narrow: { top: 0.5, right: 0.5, bottom: 0.5, left: 0.5 },
    moderate: { top: 1, right: 0.75, bottom: 1, left: 0.75 },
    wide: { top: 1, right: 2, bottom: 1, left: 2 },
  };
  const m = presets[preset];
  if (m) setState((s) => ({ pageSetup: { ...s.pageSetup, margins: m }, dirty: true }));
}

export function registerAllCommands(): void {
  const cmds: Command[] = [
    /* ---------- File ---------- */
    { id: "file.new", label: "New Document", group: "File", icon: FilePlus2, shortcut: "Mod-N", voice: ["new document"], run: () => newDocument() },
    { id: "file.open", label: "Open…", group: "File", icon: FolderOpen, shortcut: "Mod-O", voice: ["open a file"], run: () => openFile() },
    { id: "file.save", label: "Save", group: "File", icon: Save, shortcut: "Mod-S", voice: ["save", "save the document"], run: () => saveDocument(false) },
    { id: "file.saveAs", label: "Save As…", group: "File", icon: Save, shortcut: "Mod-Shift-S", run: () => saveDocument(true) },
    { id: "file.exportDocx", label: "Export as Word (.docx)", group: "File", icon: FileDown, keywords: "word docx export", run: () => saveDocument(true, "docx") },
    { id: "file.exportPdf", label: "Export as PDF", group: "File", icon: FileDown, keywords: "pdf print", run: () => { toast("Choose “Save as PDF” as the printer."); printDocument(); } },
    { id: "file.exportHtml", label: "Export as Web Page (.html)", group: "File", icon: Globe, run: () => saveDocument(true, "html") },
    { id: "file.exportMd", label: "Export as Markdown (.md)", group: "File", icon: FileText, run: () => saveDocument(true, "md") },
    { id: "file.exportTxt", label: "Export as Plain Text (.txt)", group: "File", icon: FileText, run: () => saveDocument(true, "txt") },
    { id: "file.print", label: "Print…", group: "File", icon: Printer, shortcut: "Mod-P", voice: ["print the document"], run: printDocument },
    { id: "file.backstage", label: "File Menu", group: "File", icon: FileText, run: () => setState({ backstage: true }) },
    { id: "file.options", label: "Options", group: "File", icon: Settings, keywords: "settings preferences", run: dialog("options") },

    /* ---------- Edit ---------- */
    { id: "edit.undo", label: "Undo", group: "Edit", icon: Undo2, shortcut: "Mod-Z", voice: ["undo"], run: () => ed().chain().focus().undo().run(), isEnabled: () => !!getEditor()?.can().undo() },
    { id: "edit.redo", label: "Redo", group: "Edit", icon: Redo2, shortcut: "Mod-Y", voice: ["redo"], run: () => ed().chain().focus().redo().run(), isEnabled: () => !!getEditor()?.can().redo() },
    { id: "edit.cut", label: "Cut", group: "Edit", icon: Scissors, shortcut: "Mod-X", run: () => { ed().commands.focus(); document.execCommand("cut"); } },
    { id: "edit.copy", label: "Copy", group: "Edit", icon: Copy, shortcut: "Mod-C", run: () => { ed().commands.focus(); document.execCommand("copy"); } },
    { id: "edit.paste", label: "Paste", group: "Edit", icon: ClipboardPaste, shortcut: "Mod-V", run: () => paste(false) },
    { id: "edit.pasteText", label: "Paste Text Only", group: "Edit", icon: ClipboardPaste, shortcut: "Mod-Shift-V", run: () => paste(true) },
    { id: "edit.selectAll", label: "Select All", group: "Edit", shortcut: "Mod-A", voice: ["select all"], run: () => ed().chain().focus().selectAll().run() },
    { id: "edit.find", label: "Find", group: "Edit", icon: Search, shortcut: "Mod-F", voice: ["find quarterly"], run: (a) => setState({ dialog: "find", findQuery: (a?.query as string) ?? "" }) },
    { id: "edit.replace", label: "Replace", group: "Edit", icon: Replace, shortcut: "Mod-H", run: dialog("find") },
    { id: "edit.formatPainter", label: "Format Painter", group: "Edit", icon: Paintbrush, run: () => capturePainter(false), isActive: () => !!getState().formatPainter },
    { id: "edit.formatPainterSticky", label: "Format Painter (keep on)", group: "Edit", icon: Paintbrush, run: () => capturePainter(true) },

    /* ---------- Character formatting ---------- */
    { id: "format.bold", label: "Bold", group: "Font", icon: Bold, shortcut: "Mod-B", takesTarget: true, voice: ["bold that", "make the last sentence bold"], run: () => ed().chain().focus().toggleBold().run(), isActive: active("bold") },
    { id: "format.italic", label: "Italic", group: "Font", icon: Italic, shortcut: "Mod-I", takesTarget: true, voice: ["italicize that", "make the last word italic"], run: () => ed().chain().focus().toggleItalic().run(), isActive: active("italic") },
    { id: "format.underline", label: "Underline", group: "Font", icon: Underline, shortcut: "Mod-U", takesTarget: true, voice: ["underline that"], run: () => ed().chain().focus().toggleUnderline().run(), isActive: active("underline") },
    { id: "format.strike", label: "Strikethrough", group: "Font", icon: Strikethrough, takesTarget: true, voice: ["strike through that"], run: () => ed().chain().focus().toggleStrike().run(), isActive: active("strike") },
    { id: "format.subscript", label: "Subscript", group: "Font", icon: Subscript, shortcut: "Mod-=", takesTarget: true, run: () => ed().chain().focus().toggleSubscript().run(), isActive: active("subscript") },
    { id: "format.superscript", label: "Superscript", group: "Font", icon: Superscript, shortcut: "Mod-Shift-=", takesTarget: true, run: () => ed().chain().focus().toggleSuperscript().run(), isActive: active("superscript") },
    { id: "format.code", label: "Inline Code", group: "Font", icon: Code, takesTarget: true, run: () => ed().chain().focus().toggleCode().run(), isActive: active("code") },
    {
      id: "format.highlight", label: "Text Highlight Color", group: "Font", icon: Highlighter, takesTarget: true, voice: ["highlight that"],
      run: (a) => {
        const color = (a?.color as string) ?? "#ffff00";
        if (color === "none") ed().chain().focus().unsetHighlight().run();
        else ed().chain().focus().toggleHighlight({ color }).run();
      },
      isActive: active("highlight"),
    },
    {
      id: "format.color", label: "Font Color", group: "Font", icon: Baseline, takesTarget: true, voice: ["make that red"],
      run: (a) => {
        const color = (a?.color as string) ?? "#c00000";
        if (color === "none") ed().chain().focus().unsetColor().run();
        else ed().chain().focus().setColor(color).run();
      },
    },
    { id: "format.fontFamily", label: "Font", group: "Font", icon: Type, takesTarget: true, run: (a) => ed().chain().focus().setFontFamily(String(a?.name ?? "Calibri")).run() },
    { id: "format.fontSize", label: "Font Size", group: "Font", takesTarget: true, run: (a) => ed().chain().focus().setFontSize(`${Number(a?.size ?? 11)}pt`).run() },
    {
      id: "format.grow", label: "Increase Font Size", group: "Font", icon: AArrowUp, shortcut: "Mod-]", takesTarget: true, voice: ["make that bigger"],
      run: () => { const cur = currentFontSizePt(); const next = FONT_SIZES.find((s) => s > cur) ?? cur + 10; ed().chain().focus().setFontSize(`${next}pt`).run(); },
    },
    {
      id: "format.shrink", label: "Decrease Font Size", group: "Font", icon: AArrowDown, shortcut: "Mod-[", takesTarget: true, voice: ["make that smaller"],
      run: () => { const cur = currentFontSizePt(); const next = [...FONT_SIZES].reverse().find((s) => s < cur) ?? Math.max(1, cur - 1); ed().chain().focus().setFontSize(`${next}pt`).run(); },
    },
    { id: "format.case", label: "Change Case", group: "Font", icon: CaseSensitive, shortcut: "Shift-F3", takesTarget: true, voice: ["make that uppercase", "capitalize that"], run: (a) => applyCase(ed(), ((a?.mode as CaseMode) ?? "upper")) },
    { id: "format.clear", label: "Clear All Formatting", group: "Font", icon: Eraser, shortcut: "Mod-Space", takesTarget: true, voice: ["clear formatting"], run: () => ed().chain().focus().unsetAllMarks().clearNodes().setParagraphFormat({ indentLeft: null, indentFirst: null, indentRight: null, lineHeight: null, spaceAfter: null, spaceBefore: null, styleName: null }).unsetTextAlign().run() },

    /* ---------- Paragraph ---------- */
    { id: "para.alignLeft", label: "Align Left", group: "Paragraph", icon: AlignLeft, shortcut: "Mod-L", voice: ["align left"], run: () => ed().chain().focus().setTextAlign("left").run(), isActive: () => !!getEditor()?.isActive({ textAlign: "left" }) },
    { id: "para.alignCenter", label: "Center", group: "Paragraph", icon: AlignCenter, shortcut: "Mod-E", voice: ["center that"], run: () => ed().chain().focus().setTextAlign("center").run(), isActive: () => !!getEditor()?.isActive({ textAlign: "center" }) },
    { id: "para.alignRight", label: "Align Right", group: "Paragraph", icon: AlignRight, shortcut: "Mod-R", voice: ["align right"], run: () => ed().chain().focus().setTextAlign("right").run(), isActive: () => !!getEditor()?.isActive({ textAlign: "right" }) },
    { id: "para.alignJustify", label: "Justify", group: "Paragraph", icon: AlignJustify, shortcut: "Mod-J", voice: ["justify that"], run: () => ed().chain().focus().setTextAlign("justify").run(), isActive: () => !!getEditor()?.isActive({ textAlign: "justify" }) },
    { id: "para.bulletList", label: "Bullets", group: "Paragraph", icon: List, shortcut: "Mod-Shift-L", voice: ["start a bulleted list", "make that a bullet list"], run: () => ed().chain().focus().toggleBulletList().run(), isActive: active("bulletList") },
    { id: "para.orderedList", label: "Numbering", group: "Paragraph", icon: ListOrdered, shortcut: "Mod-Shift-7", voice: ["start a numbered list"], run: () => ed().chain().focus().toggleOrderedList().run(), isActive: active("orderedList") },
    { id: "para.taskList", label: "Checklist", group: "Paragraph", icon: ListTodo, shortcut: "Mod-Shift-9", voice: ["start a checklist"], run: () => ed().chain().focus().toggleTaskList().run(), isActive: active("taskList") },
    {
      id: "para.endList", label: "End List", group: "Paragraph", voice: ["stop the list"],
      run: () => { const e = ed(); for (let i = 0; i < 8 && (e.isActive("listItem") || e.isActive("taskItem")); i++) { if (!e.chain().focus().liftListItem(e.isActive("taskItem") ? "taskItem" : "listItem").run()) break; } },
    },
    { id: "para.indent", label: "Increase Indent", group: "Paragraph", icon: IndentIncrease, shortcut: "Mod-M", voice: ["indent that"], run: () => ed().chain().focus().indentParagraph().run() },
    { id: "para.outdent", label: "Decrease Indent", group: "Paragraph", icon: IndentDecrease, shortcut: "Mod-Shift-M", voice: ["outdent that"], run: () => ed().chain().focus().outdentParagraph().run() },
    { id: "para.lineSpacing", label: "Line Spacing", group: "Paragraph", icon: Rows3, run: (a) => ed().chain().focus().setParagraphFormat({ lineHeight: Number(a?.value ?? 1.15) }).run() },
    { id: "para.spaceBefore", label: "Add Space Before Paragraph", group: "Paragraph", run: () => { const cur = getEditor()?.getAttributes("paragraph").spaceBefore; ed().chain().focus().setParagraphFormat({ spaceBefore: cur ? null : 12 }).run(); } },
    { id: "para.spaceAfter", label: "Remove Space After Paragraph", group: "Paragraph", run: () => { const cur = getEditor()?.getAttributes("paragraph").spaceAfter; ed().chain().focus().setParagraphFormat({ spaceAfter: cur === 0 ? null : 0 }).run(); } },
    { id: "para.showMarks", label: "Show/Hide ¶", group: "Paragraph", icon: Pilcrow, shortcut: "Mod-Shift-8", run: () => setState((s) => ({ showMarks: !s.showMarks })), isActive: () => getState().showMarks },
    { id: "para.normal", label: "Normal", group: "Styles", icon: Type, shortcut: "Mod-Shift-N", voice: ["make that normal text"], run: () => ed().chain().focus().setParagraph().setParagraphFormat({ styleName: null }).run(), isActive: () => !!getEditor()?.isActive("paragraph", { styleName: null }) },
    {
      id: "para.heading", label: "Heading", group: "Styles", icon: Heading1, voice: ["heading one", "make that heading two"],
      run: (a) => { const level = Math.min(6, Math.max(1, Number(a?.level ?? 1))) as 1 | 2 | 3 | 4 | 5 | 6; ed().chain().focus().setHeading({ level }).run(); },
    },
    { id: "para.h1", label: "Heading 1", group: "Styles", icon: Heading1, shortcut: "Mod-Alt-1", run: () => ed().chain().focus().toggleHeading({ level: 1 }).run(), isActive: active("heading", { level: 1 }) },
    { id: "para.h2", label: "Heading 2", group: "Styles", icon: Heading2, shortcut: "Mod-Alt-2", run: () => ed().chain().focus().toggleHeading({ level: 2 }).run(), isActive: active("heading", { level: 2 }) },
    { id: "para.h3", label: "Heading 3", group: "Styles", icon: Heading3, shortcut: "Mod-Alt-3", run: () => ed().chain().focus().toggleHeading({ level: 3 }).run(), isActive: active("heading", { level: 3 }) },
    { id: "para.title", label: "Title", group: "Styles", voice: ["make that a title"], run: () => ed().chain().focus().setParagraph().setParagraphFormat({ styleName: "title" }).run(), isActive: () => !!getEditor()?.isActive("paragraph", { styleName: "title" }) },
    { id: "para.subtitle", label: "Subtitle", group: "Styles", run: () => ed().chain().focus().setParagraph().setParagraphFormat({ styleName: "subtitle" }).run(), isActive: () => !!getEditor()?.isActive("paragraph", { styleName: "subtitle" }) },
    { id: "para.quote", label: "Quote", group: "Styles", icon: Quote, voice: ["make that a quote"], run: () => ed().chain().focus().toggleBlockquote().run(), isActive: active("blockquote") },
    { id: "para.codeBlock", label: "Code Block", group: "Styles", icon: Code, run: () => ed().chain().focus().toggleCodeBlock().run(), isActive: active("codeBlock") },

    /* ---------- Insert ---------- */
    { id: "insert.pageBreak", label: "Page Break", group: "Insert", icon: SeparatorHorizontal, shortcut: "Mod-Enter", voice: ["insert a page break", "new page"], run: () => ed().chain().focus().setPageBreak().run() },
    { id: "insert.table", label: "Table", group: "Insert", icon: Table, voice: ["insert a table with three rows and four columns"], run: (a) => { if (a?.rows) ed().chain().focus().insertTable({ rows: Number(a.rows), cols: Number(a.cols ?? 3), withHeaderRow: a.header !== false }).run(); else setState({ dialog: "insertTable" }); } },
    { id: "insert.image", label: "Picture", group: "Insert", icon: ImagePlus, voice: ["insert a picture"], run: async () => { const img = await pickImage(); if (img) ed().chain().focus().setImage({ src: img.dataUrl, alt: img.name }).run(); } },
    { id: "insert.link", label: "Link", group: "Insert", icon: Link, shortcut: "Mod-K", run: dialog("link") },
    { id: "insert.hr", label: "Horizontal Line", group: "Insert", icon: Minus, voice: ["insert a horizontal line"], run: () => ed().chain().focus().setHorizontalRule().run() },
    { id: "insert.symbol", label: "Symbol", group: "Insert", icon: Omega, run: dialog("symbol") },
    { id: "insert.dateTime", label: "Date & Time", group: "Insert", icon: CalendarClock, voice: ["insert the date"], run: (a) => { const d = new Date(); const text = a?.format === "time" ? d.toLocaleTimeString() : a?.format === "both" ? d.toLocaleString() : d.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }); const e = ed(); e.view.dispatch(e.state.tr.insertText(text)); e.commands.focus(); } },
    { id: "insert.toc", label: "Table of Contents", group: "Insert", icon: ListTree, voice: ["insert a table of contents"], run: () => ed().chain().focus().insertTableOfContents().run() },
    { id: "insert.codeBlock", label: "Code Block", group: "Insert", icon: Code, run: () => ed().chain().focus().setCodeBlock().run() },
    { id: "insert.quote", label: "Quote Block", group: "Insert", icon: Quote, run: () => ed().chain().focus().setBlockquote().run() },

    /* ---------- Table ---------- */
    { id: "table.addRowBefore", label: "Insert Row Above", group: "Table", icon: BetweenHorizontalStart, run: () => ed().chain().focus().addRowBefore().run(), isEnabled: inTable },
    { id: "table.addRowAfter", label: "Insert Row Below", group: "Table", icon: BetweenHorizontalEnd, voice: ["add a row"], run: () => ed().chain().focus().addRowAfter().run(), isEnabled: inTable },
    { id: "table.addColBefore", label: "Insert Column Left", group: "Table", icon: BetweenVerticalStart, run: () => ed().chain().focus().addColumnBefore().run(), isEnabled: inTable },
    { id: "table.addColAfter", label: "Insert Column Right", group: "Table", icon: BetweenVerticalEnd, voice: ["add a column"], run: () => ed().chain().focus().addColumnAfter().run(), isEnabled: inTable },
    { id: "table.deleteRow", label: "Delete Row", group: "Table", icon: Trash2, run: () => ed().chain().focus().deleteRow().run(), isEnabled: inTable },
    { id: "table.deleteCol", label: "Delete Column", group: "Table", icon: Trash2, run: () => ed().chain().focus().deleteColumn().run(), isEnabled: inTable },
    { id: "table.delete", label: "Delete Table", group: "Table", icon: Trash2, destructive: true, run: () => ed().chain().focus().deleteTable().run(), isEnabled: inTable },
    { id: "table.merge", label: "Merge Cells", group: "Table", icon: TableCellsMerge, run: () => ed().chain().focus().mergeCells().run(), isEnabled: inTable },
    { id: "table.split", label: "Split Cell", group: "Table", icon: TableCellsSplit, run: () => ed().chain().focus().splitCell().run(), isEnabled: inTable },
    { id: "table.headerRow", label: "Header Row", group: "Table", run: () => ed().chain().focus().toggleHeaderRow().run(), isEnabled: inTable },

    /* ---------- Layout ---------- */
    { id: "layout.margins", label: "Margins", group: "Layout", icon: RectangleVertical, run: (a) => marginPreset(String(a?.preset ?? "normal")) },
    { id: "layout.orientation", label: "Orientation", group: "Layout", icon: RectangleHorizontal, voice: ["switch to landscape"], run: (a) => setState((s) => ({ pageSetup: { ...s.pageSetup, orientation: (a?.value as "portrait") ?? (s.pageSetup.orientation === "portrait" ? "landscape" : "portrait") }, dirty: true })) },
    { id: "layout.size", label: "Size", group: "Layout", icon: Columns2, run: (a) => setState((s) => ({ pageSetup: { ...s.pageSetup, size: (a?.size as PaperSizeId) ?? "letter" }, dirty: true })) },
    { id: "layout.pageSetup", label: "Page Setup…", group: "Layout", icon: Settings, run: dialog("pageSetup") },
    { id: "layout.paragraph", label: "Paragraph Settings…", group: "Layout", run: dialog("paragraph") },
    { id: "layout.font", label: "Font Settings…", group: "Font", icon: Type, shortcut: "Mod-D", run: dialog("font") },

    /* ---------- Review ---------- */
    { id: "review.wordCount", label: "Word Count", group: "Review", icon: Hash, voice: ["how many words"], run: dialog("wordCount") },
    { id: "review.newComment", label: "New Comment", group: "Review", icon: MessageSquarePlus, shortcut: "Mod-Alt-M", voice: ["add a comment"], run: addComment },
    { id: "review.comments", label: "Show Comments", group: "Review", icon: MessagesSquare, run: () => setState((s) => ({ showComments: !s.showComments })), isActive: () => getState().showComments },
    { id: "review.spellcheck", label: "Check Spelling As You Type", group: "Review", icon: SpellCheck, shortcut: "F7", run: () => setState((s) => ({ spellcheck: !s.spellcheck })), isActive: () => getState().spellcheck },
    { id: "review.readAloud", label: "Read Aloud", group: "Review", icon: Volume2, shortcut: "Mod-Alt-Space", voice: ["read that back"], run: readAloud },

    /* ---------- View ---------- */
    { id: "view.print", label: "Print Layout", group: "View", icon: FileText, voice: ["print layout"], run: () => setState({ view: "print" as ViewMode }), isActive: () => getState().view === "print" },
    { id: "view.web", label: "Web Layout", group: "View", icon: Globe, run: () => setState({ view: "web" as ViewMode }), isActive: () => getState().view === "web" },
    { id: "view.read", label: "Read Mode", group: "View", icon: BookOpen, run: () => setState({ view: "read" as ViewMode }), isActive: () => getState().view === "read" },
    { id: "view.focus", label: "Focus Mode", group: "View", icon: Focus, shortcut: "F11", voice: ["focus mode"], run: () => setState((s) => ({ view: s.view === "focus" ? "print" : "focus" })), isActive: () => getState().view === "focus" },
    { id: "view.ruler", label: "Ruler", group: "View", icon: Ruler, run: () => setState((s) => ({ showRuler: !s.showRuler })), isActive: () => getState().showRuler },
    { id: "view.nav", label: "Navigation Pane", group: "View", icon: PanelLeft, shortcut: "Mod-Shift-F", voice: ["show the navigation pane"], run: () => setState((s) => ({ showNav: !s.showNav })), isActive: () => getState().showNav },
    { id: "view.zoomIn", label: "Zoom In", group: "View", icon: ZoomIn, voice: ["zoom in"], run: () => setZoom(getState().zoom + 0.1) },
    { id: "view.zoomOut", label: "Zoom Out", group: "View", icon: ZoomOut, shortcut: "Mod--", voice: ["zoom out"], run: () => setZoom(getState().zoom - 0.1) },
    { id: "view.zoom100", label: "100%", group: "View", shortcut: "Mod-0", run: () => setZoom(1) },
    { id: "view.pageWidth", label: "Page Width", group: "View", run: () => { const sc = document.querySelector(".scroller"); const pw = document.querySelector<HTMLElement>(".pages-zoom")?.offsetWidth ?? 816; if (sc) setZoom((sc.clientWidth - 48) / pw); } },
    { id: "view.onePage", label: "One Page", group: "View", run: () => { const sc = document.querySelector(".scroller"); const sh = document.querySelector<HTMLElement>(".sheet")?.offsetHeight ?? 1056; if (sc) setZoom((sc.clientHeight - 48) / sh); } },
    { id: "view.theme", label: "App Theme", group: "View", icon: Moon, run: (a) => setState({ theme: ((a?.theme as Theme) ?? "dark") }) },
    { id: "view.themeDark", label: "Dark Theme", group: "View", icon: Moon, voice: ["dark mode"], run: () => setState({ theme: "dark" }), isActive: () => getState().theme === "dark" },
    { id: "view.themeOled", label: "Black (OLED) Theme", group: "View", icon: Moon, run: () => setState({ theme: "oled" }), isActive: () => getState().theme === "oled" },
    { id: "view.themeLight", label: "Light Theme", group: "View", icon: Sun, voice: ["light mode"], run: () => setState({ theme: "light" }), isActive: () => getState().theme === "light" },
    { id: "view.themeContrast", label: "High Contrast Theme", group: "View", icon: Contrast, run: () => setState({ theme: "contrast" }), isActive: () => getState().theme === "contrast" },
    { id: "view.pageMode", label: "Page Color", group: "View", icon: PaintBucket, run: (a) => setState({ pageMode: ((a?.mode as PageMode) ?? "dark") }) },
    { id: "view.palette", label: "Command Palette", group: "View", icon: CommandIcon, shortcut: "Mod-Shift-P", run: () => setState({ palette: true }) },

    /* ---------- Dictation ---------- */
    { id: "dictation.toggle", label: "Dictate", group: "Dictation", icon: Mic, shortcut: "Mod-Shift-D", run: () => toggleDictation(), isActive: () => getState().dictation.status !== "off" && getState().dictation.status !== "error" },
    { id: "dictation.mode", label: "Dictation Mode", group: "Dictation", run: (a) => setState((s) => ({ dictationSettings: { ...s.dictationSettings, mode: ((a?.mode as DictationMode) ?? "smart") } })) },
    { id: "dictation.settings", label: "Dictation Settings", group: "Dictation", icon: Settings, run: () => setState({ dialog: "options", optionsTab: "dictation" }) },
    { id: "dictation.test", label: "Dictation Test Console", group: "Dictation", icon: FlaskConical, keywords: "try understanding typed", run: dialog("dictationTest") },

    /* ---------- Help ---------- */
    { id: "help.shortcuts", label: "Keyboard Shortcuts", group: "Help", icon: Keyboard, shortcut: "F1", run: dialog("shortcuts") },
    { id: "help.about", label: "About Dictator", group: "Help", icon: Info, run: dialog("about") },
  ];
  // Rewrite in a style (also in the document right-click menu).
  for (const t of ALL_STYLES) {
    cmds.push({
      id: `rewrite.${t.id}`,
      label: `Rewrite: ${t.label}`,
      group: "Rewrite",
      icon: Wand2,
      keywords: `rewrite tone style ${t.hint}`,
      voice: t.voice,
      takesTarget: true,
      run: () => void startRewrite(t.id),
    });
  }
  cmds.push({ id: "rewrite.custom", label: "Rewrite: Custom style…", group: "Rewrite", icon: Wand2, keywords: "rewrite tone style custom", run: () => openCustomRewrite() });
  register(cmds);
}
