import { unzipSync, strFromU8 } from "fflate";
import type { JSONContent } from "@tiptap/core";
import type { CommentItem, PageSetup, PaperSizeId } from "../state/store";
import { PAPER_SIZES, defaultPageSetup } from "../state/store";

/**
 * Native DOCX (WordprocessingML) importer.
 * Keeps paragraph styles, alignment, indents, spacing, line height, run formatting
 * (font, size, color, highlight, bold/italic/underline/strike, sub/superscript), lists,
 * tables (with merged cells), images, hyperlinks, page breaks, comments, page size/margins
 * and header/footer text with page-number fields.
 */

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const WP = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing";

export interface DocxImportResult {
  doc: JSONContent;
  pageSetup: PageSetup;
  comments: CommentItem[];
  title: string | null;
}

type Files = Record<string, Uint8Array>;
type Mark = { type: string; attrs?: Record<string, unknown> };

function parseXml(files: Files, path: string): Document | null {
  const f = files[path];
  if (!f) return null;
  return new DOMParser().parseFromString(strFromU8(f), "application/xml");
}

function wAttr(el: Element | null | undefined, name: string): string | null {
  if (!el) return null;
  return el.getAttributeNS(W, name) ?? el.getAttribute(`w:${name}`);
}

function child(el: Element | null | undefined, name: string): Element | null {
  if (!el) return null;
  for (const c of Array.from(el.children)) if (c.localName === name && c.namespaceURI === W) return c;
  return null;
}

function children(el: Element | null | undefined, name?: string): Element[] {
  if (!el) return [];
  return Array.from(el.children).filter((c) => (name ? c.localName === name : true));
}

function onOff(el: Element | null): boolean {
  if (!el) return false;
  const v = wAttr(el, "val");
  return v == null || !["0", "false", "off", "none"].includes(v);
}

const twipToPt = (v: string | null) => (v == null ? null : Math.round((parseInt(v, 10) / 20) * 10) / 10);

const HIGHLIGHTS: Record<string, string> = {
  yellow: "#ffff00",
  green: "#00ff00",
  cyan: "#00ffff",
  magenta: "#ff00ff",
  blue: "#0000ff",
  red: "#ff0000",
  darkBlue: "#000080",
  darkCyan: "#008080",
  darkGreen: "#008000",
  darkMagenta: "#800080",
  darkRed: "#800000",
  darkYellow: "#808000",
  darkGray: "#808080",
  lightGray: "#c0c0c0",
  black: "#000000",
  white: "#ffffff",
};

interface Rels {
  [id: string]: { target: string; type: string; external: boolean };
}

function readRels(files: Files, path: string): Rels {
  const doc = parseXml(files, path);
  const out: Rels = {};
  if (!doc) return out;
  for (const r of Array.from(doc.getElementsByTagName("Relationship"))) {
    out[r.getAttribute("Id")!] = {
      target: r.getAttribute("Target") ?? "",
      type: r.getAttribute("Type") ?? "",
      external: r.getAttribute("TargetMode") === "External",
    };
  }
  return out;
}

interface NumberingInfo {
  /** numId → ilvl → "bullet" | "ordered" */
  [numId: string]: Record<string, "bullet" | "ordered">;
}

function readNumbering(files: Files): NumberingInfo {
  const doc = parseXml(files, "word/numbering.xml");
  const out: NumberingInfo = {};
  if (!doc) return out;
  const abstract: Record<string, Record<string, "bullet" | "ordered">> = {};
  for (const an of Array.from(doc.getElementsByTagNameNS(W, "abstractNum"))) {
    const id = wAttr(an, "abstractNumId")!;
    abstract[id] = {};
    for (const lvl of children(an, "lvl")) {
      const fmt = wAttr(child(lvl, "numFmt"), "val");
      abstract[id][wAttr(lvl, "ilvl") ?? "0"] = fmt === "bullet" || fmt === "none" ? "bullet" : "ordered";
    }
  }
  for (const num of Array.from(doc.getElementsByTagNameNS(W, "num"))) {
    const absId = wAttr(child(num, "abstractNumId"), "val");
    if (absId && abstract[absId]) out[wAttr(num, "numId")!] = abstract[absId];
  }
  return out;
}

interface StyleInfo {
  /** paragraph style id → our block mapping */
  paragraph: Record<string, { heading?: number; title?: boolean; subtitle?: boolean; quote?: boolean; code?: boolean }>;
  defaultFont: string | null;
  defaultSizePt: number | null;
}

function readStyles(files: Files): StyleInfo {
  const doc = parseXml(files, "word/styles.xml");
  const info: StyleInfo = { paragraph: {}, defaultFont: null, defaultSizePt: null };
  if (!doc) return info;
  const rPrDefault = doc.getElementsByTagNameNS(W, "rPrDefault")[0];
  const rFonts = rPrDefault?.getElementsByTagNameNS(W, "rFonts")[0];
  info.defaultFont = rFonts ? wAttr(rFonts, "ascii") : null;
  const sz = rPrDefault?.getElementsByTagNameNS(W, "sz")[0];
  info.defaultSizePt = sz ? parseInt(wAttr(sz, "val") ?? "22", 10) / 2 : null;
  for (const s of Array.from(doc.getElementsByTagNameNS(W, "style"))) {
    if (wAttr(s, "type") !== "paragraph") continue;
    const id = wAttr(s, "styleId") ?? "";
    const name = (wAttr(child(s, "name"), "val") ?? id).toLowerCase();
    const outline = wAttr(child(child(s, "pPr"), "outlineLvl"), "val");
    const m = /^heading\s*(\d)$/.exec(name);
    if (m) info.paragraph[id] = { heading: Math.min(6, parseInt(m[1], 10)) };
    else if (outline != null && parseInt(outline, 10) < 6) info.paragraph[id] = { heading: parseInt(outline, 10) + 1 };
    else if (name === "title") info.paragraph[id] = { title: true };
    else if (name === "subtitle") info.paragraph[id] = { subtitle: true };
    else if (name === "quote" || name === "intense quote") info.paragraph[id] = { quote: true };
    else if (/code|html preformatted|plain text/.test(name)) info.paragraph[id] = { code: true };
  }
  return info;
}

interface Ctx {
  files: Files;
  rels: Rels;
  numbering: NumberingInfo;
  styles: StyleInfo;
  openComments: Set<string>;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(s);
}

function imageNode(drawing: Element, ctx: Ctx): JSONContent | null {
  const blip = drawing.getElementsByTagNameNS(A, "blip")[0];
  const embed = blip?.getAttributeNS(R, "embed") ?? blip?.getAttribute("r:embed");
  if (!embed) return null;
  const rel = ctx.rels[embed];
  if (!rel) return null;
  const path = `word/${rel.target.replace(/^\/?word\//, "").replace(/^\.\//, "")}`;
  const bytes = ctx.files[path];
  if (!bytes) return null;
  const ext = path.split(".").pop()?.toLowerCase() ?? "png";
  const mime = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : ext === "svg" ? "image/svg+xml" : `image/${ext}`;
  const extent = drawing.getElementsByTagNameNS(WP, "extent")[0];
  const emuToPx = (v: string | null) => (v ? Math.round(parseInt(v, 10) / 9525) : null);
  const docPr = drawing.getElementsByTagNameNS(WP, "docPr")[0];
  return {
    type: "image",
    attrs: {
      src: `data:${mime};base64,${bytesToBase64(bytes)}`,
      alt: docPr?.getAttribute("descr") ?? null,
      title: docPr?.getAttribute("title") ?? null,
      width: emuToPx(extent?.getAttribute("cx") ?? null),
      height: emuToPx(extent?.getAttribute("cy") ?? null),
    },
  };
}

function runMarks(rPr: Element | null, extra: Mark[]): Mark[] {
  const marks: Mark[] = [...extra];
  if (!rPr) return marks;
  if (onOff(child(rPr, "b"))) marks.push({ type: "bold" });
  if (onOff(child(rPr, "i"))) marks.push({ type: "italic" });
  const u = child(rPr, "u");
  if (u && wAttr(u, "val") !== "none") marks.push({ type: "underline" });
  if (onOff(child(rPr, "strike")) || onOff(child(rPr, "dstrike"))) marks.push({ type: "strike" });
  const va = wAttr(child(rPr, "vertAlign"), "val");
  if (va === "subscript") marks.push({ type: "subscript" });
  if (va === "superscript") marks.push({ type: "superscript" });
  const hl = wAttr(child(rPr, "highlight"), "val");
  if (hl && hl !== "none" && HIGHLIGHTS[hl]) marks.push({ type: "highlight", attrs: { color: HIGHLIGHTS[hl] } });
  const ts: Record<string, unknown> = {};
  const color = wAttr(child(rPr, "color"), "val");
  if (color && color !== "auto" && /^[0-9a-f]{6}$/i.test(color)) ts.color = `#${color.toLowerCase()}`;
  const fonts = child(rPr, "rFonts");
  const font = wAttr(fonts, "ascii") ?? wAttr(fonts, "hAnsi");
  if (font) ts.fontFamily = font;
  const sz = wAttr(child(rPr, "sz"), "val");
  if (sz) ts.fontSize = `${parseInt(sz, 10) / 2}pt`;
  const shd = wAttr(child(rPr, "shd"), "fill");
  if (shd && shd !== "auto" && /^[0-9a-f]{6}$/i.test(shd) && !hl) ts.backgroundColor = `#${shd.toLowerCase()}`;
  if (Object.keys(ts).length) marks.push({ type: "textStyle", attrs: ts });
  return marks;
}

/** Inline content of a paragraph. Returns inline nodes plus a flag if a page break was found. */
function inlines(p: Element, ctx: Ctx, extra: Mark[] = []): { nodes: JSONContent[]; pageBreak: boolean } {
  const nodes: JSONContent[] = [];
  let pageBreak = false;
  const commentMarks = (): Mark[] => [...ctx.openComments].map((id) => ({ type: "comment", attrs: { id } }));
  const pushText = (text: string, marks: Mark[]) => {
    if (!text) return;
    const all = [...marks, ...commentMarks()];
    nodes.push(all.length ? { type: "text", text, marks: all } : { type: "text", text });
  };
  const walk = (el: Element, marks: Mark[]) => {
    for (const c of Array.from(el.children)) {
      const n = c.localName;
      if (n === "r") {
        const rm = runMarks(child(c, "rPr"), marks);
        for (const rc of Array.from(c.children)) {
          const rn = rc.localName;
          if (rn === "t") pushText(rc.textContent ?? "", rm);
          else if (rn === "tab") pushText("\t", rm);
          else if (rn === "noBreakHyphen") pushText("‑", rm);
          else if (rn === "softHyphen") pushText("­", rm);
          else if (rn === "sym") {
            const code = wAttr(rc, "char");
            if (code) pushText(String.fromCharCode(parseInt(code, 16) & 0xffff), rm);
          } else if (rn === "br") {
            const t = wAttr(rc, "type");
            if (t === "page") pageBreak = true;
            else nodes.push({ type: "hardBreak" });
          } else if (rn === "drawing" || rn === "pict") {
            const img = imageNode(rc, ctx);
            if (img) nodes.push(img);
          }
        }
      } else if (n === "hyperlink") {
        const id = c.getAttributeNS(R, "id") ?? c.getAttribute("r:id");
        const anchor = wAttr(c, "anchor");
        const href = id && ctx.rels[id] ? ctx.rels[id].target : anchor ? `#${anchor}` : null;
        walk(c, href ? [...marks, { type: "link", attrs: { href } }] : marks);
      } else if (n === "commentRangeStart") {
        const id = wAttr(c, "id");
        if (id) ctx.openComments.add(`docx-${id}`);
      } else if (n === "commentRangeEnd") {
        const id = wAttr(c, "id");
        if (id) ctx.openComments.delete(`docx-${id}`);
      } else if (n === "ins" || n === "smartTag" || n === "sdt" || n === "sdtContent" || n === "fldSimple" || n === "customXml") {
        walk(c, marks);
      }
      // w:del (deleted tracked text) is skipped: we import the document as it reads with changes accepted.
    }
  };
  walk(p, extra);
  return { nodes, pageBreak };
}

function paragraphAttrs(pPr: Element | null): Record<string, unknown> {
  const a: Record<string, unknown> = {};
  if (!pPr) return a;
  const jc = wAttr(child(pPr, "jc"), "val");
  if (jc === "center") a.textAlign = "center";
  else if (jc === "right" || jc === "end") a.textAlign = "right";
  else if (jc === "both" || jc === "distribute") a.textAlign = "justify";
  const ind = child(pPr, "ind");
  if (ind) {
    const left = twipToPt(wAttr(ind, "left") ?? wAttr(ind, "start"));
    const right = twipToPt(wAttr(ind, "right") ?? wAttr(ind, "end"));
    const first = twipToPt(wAttr(ind, "firstLine"));
    const hanging = twipToPt(wAttr(ind, "hanging"));
    if (left) a.indentLeft = left;
    if (right) a.indentRight = right;
    if (first) a.indentFirst = first;
    else if (hanging) a.indentFirst = -hanging;
  }
  const sp = child(pPr, "spacing");
  if (sp) {
    const before = twipToPt(wAttr(sp, "before"));
    const after = twipToPt(wAttr(sp, "after"));
    if (before != null) a.spaceBefore = before;
    if (after != null) a.spaceAfter = after;
    const line = wAttr(sp, "line");
    const rule = wAttr(sp, "lineRule");
    if (line && (rule == null || rule === "auto")) a.lineHeight = Math.round((parseInt(line, 10) / 240) * 100) / 100;
  }
  if (onOff(child(pPr, "keepNext"))) a.keepWithNext = true;
  if (onOff(child(pPr, "pageBreakBefore"))) a.pageBreakBefore = true;
  return a;
}

interface ListFrame {
  type: "bulletList" | "orderedList";
  numId: string;
  level: number;
  node: JSONContent;
}

function body(container: Element, ctx: Ctx): JSONContent[] {
  const out: JSONContent[] = [];
  let listStack: ListFrame[] = [];

  const closeLists = () => {
    listStack = [];
  };

  for (const el of Array.from(container.children)) {
    if (el.localName === "p") {
      const pPr = child(el, "pPr");
      const styleId = wAttr(child(pPr, "pStyle"), "val") ?? "";
      const style = ctx.styles.paragraph[styleId] ?? {};
      const attrs = paragraphAttrs(pPr);
      const { nodes, pageBreak } = inlines(el, ctx, style.code ? [{ type: "code" }] : []);
      const numPr = child(pPr, "numPr");
      const numId = wAttr(child(numPr, "numId"), "val");
      const ilvl = parseInt(wAttr(child(numPr, "ilvl"), "val") ?? "0", 10);

      if (numId && numId !== "0" && ctx.numbering[numId]) {
        const kind = ctx.numbering[numId][String(ilvl)] ?? ctx.numbering[numId]["0"] ?? "bullet";
        const type = kind === "bullet" ? "bulletList" : "orderedList";
        delete attrs.indentLeft;
        delete attrs.indentFirst;
        const para: JSONContent = { type: "paragraph", attrs, content: nodes.length ? nodes : undefined };
        const item: JSONContent = { type: "listItem", content: [para] };
        // Pop deeper levels.
        while (listStack.length && listStack[listStack.length - 1].level > ilvl) listStack.pop();
        let top = listStack[listStack.length - 1];
        if (top && top.level === ilvl && (top.type !== type || top.numId !== numId)) {
          listStack.pop();
          top = listStack[listStack.length - 1];
        }
        if (!top || top.level < ilvl) {
          const list: JSONContent = { type, content: [] };
          if (top) {
            const parentItem = top.node.content![top.node.content!.length - 1];
            parentItem.content!.push(list);
          } else out.push(list);
          listStack.push({ type, numId, level: ilvl, node: list });
          top = listStack[listStack.length - 1];
        }
        top.node.content!.push(item);
        if (pageBreak) out.push({ type: "pageBreak" });
        continue;
      }
      closeLists();

      let node: JSONContent;
      if (style.heading) node = { type: "heading", attrs: { ...attrs, level: style.heading }, content: nodes };
      else if (style.title) node = { type: "paragraph", attrs: { ...attrs, styleName: "title" }, content: nodes };
      else if (style.subtitle) node = { type: "paragraph", attrs: { ...attrs, styleName: "subtitle" }, content: nodes };
      else node = { type: "paragraph", attrs, content: nodes };
      if (!node.content?.length) delete node.content;

      // A paragraph holding only a page break becomes a page-break block.
      const onlyBreak = pageBreak && !nodes.some((n) => n.type !== "text" || (n.text ?? "").trim());
      if (onlyBreak) {
        out.push({ type: "pageBreak" });
        continue;
      }
      if (style.quote) out.push({ type: "blockquote", content: [node] });
      else out.push(node);
      if (pageBreak) out.push({ type: "pageBreak" });
    } else if (el.localName === "tbl") {
      closeLists();
      out.push(table(el, ctx));
    } else if (el.localName === "sdt") {
      closeLists();
      const content = child(el, "sdtContent");
      // Word's TOC lives in an sdt with docPartGallery "Table of Contents".
      const gallery = el.getElementsByTagNameNS(W, "docPartGallery")[0];
      if (gallery && /table of contents/i.test(wAttr(gallery, "val") ?? "")) out.push({ type: "tableOfContents" });
      else if (content) out.push(...body(content, ctx));
    }
  }
  return out;
}

function table(tbl: Element, ctx: Ctx): JSONContent {
  const rows = children(tbl, "tr");
  // Pass 1: build a grid with vMerge info so we can compute rowspans.
  type Cell = { el: Element; colspan: number; vMerge: "restart" | "continue" | null; col: number };
  const grid: Cell[][] = rows.map((tr) => {
    let col = 0;
    return children(tr, "tc").map((tc) => {
      const tcPr = child(tc, "tcPr");
      const colspan = parseInt(wAttr(child(tcPr, "gridSpan"), "val") ?? "1", 10);
      const vm = child(tcPr, "vMerge");
      const vMerge = vm ? (wAttr(vm, "val") === "restart" ? "restart" : "continue") : null;
      const c: Cell = { el: tc, colspan, vMerge, col };
      col += colspan;
      return c;
    });
  });
  const headerRows = rows.map((tr) => onOff(child(child(tr, "trPr"), "tblHeader")));
  const content: JSONContent[] = grid.map((row, ri) => ({
    type: "tableRow",
    content: row
      .filter((c) => c.vMerge !== "continue")
      .map((c) => {
        let rowspan = 1;
        if (c.vMerge === "restart") {
          for (let r = ri + 1; r < grid.length; r++) {
            const below = grid[r].find((x) => x.col === c.col);
            if (below?.vMerge === "continue") rowspan++;
            else break;
          }
        }
        const cellContent = body(c.el, ctx);
        return {
          type: headerRows[ri] ? "tableHeader" : "tableCell",
          attrs: { colspan: c.colspan, rowspan, colwidth: null },
          content: cellContent.length ? cellContent : [{ type: "paragraph" }],
        };
      }),
  }));
  return { type: "table", content: content.filter((r) => r.content!.length) };
}

function headerFooterText(files: Files, rels: Rels, sectPr: Element | null, kind: "header" | "footer"): string {
  const refs = sectPr ? children(sectPr, `${kind}Reference`) : [];
  const ref = refs.find((r) => wAttr(r, "type") === "default") ?? refs[0];
  if (!ref) return "";
  const id = ref.getAttributeNS(R, "id") ?? ref.getAttribute("r:id");
  const rel = id ? rels[id] : null;
  if (!rel) return "";
  const doc = parseXml(files, `word/${rel.target.replace(/^\/?word\//, "")}`);
  if (!doc) return "";
  const lines: string[] = [];
  for (const p of Array.from(doc.getElementsByTagNameNS(W, "p"))) {
    let line = "";
    // Complex fields: begin → instrText → separate → cached result (skipped) → end.
    let inField = false;
    let emitted = false;
    let instr = "";
    const emitField = () => {
      if (emitted) return;
      emitted = true;
      if (/\bNUMPAGES\b/.test(instr)) line += "{PAGES}";
      else if (/\bPAGE\b/.test(instr)) line += "{PAGE}";
      else if (/\bTITLE\b/.test(instr)) line += "{TITLE}";
      else if (/\b(DATE|TIME)\b/.test(instr)) line += "{DATE}";
    };
    for (const node of Array.from(p.getElementsByTagNameNS(W, "*"))) {
      const n = node.localName;
      if (n === "fldChar") {
        const t = wAttr(node, "fldCharType");
        if (t === "begin") {
          inField = true;
          emitted = false;
          instr = "";
        } else if (t === "separate") {
          emitField();
        } else if (t === "end") {
          emitField();
          inField = false;
        }
      } else if (n === "instrText") instr += node.textContent ?? "";
      else if (n === "fldSimple") {
        const i = wAttr(node, "instr") ?? "";
        line += /NUMPAGES/.test(i) ? "{PAGES}" : /PAGE/.test(i) ? "{PAGE}" : "";
      } else if (n === "t" && !inField) {
        // skip cached field results between "separate" and "end"
        const parentField = node.parentElement?.parentElement?.localName === "fldSimple";
        if (!parentField) line += node.textContent ?? "";
      } else if (n === "tab" && !inField) line += "\t";
    }
    if (line.trim()) lines.push(line);
  }
  return lines.join("\n");
}

function pageSetupFrom(sectPr: Element | null, files: Files, rels: Rels): PageSetup {
  const ps: PageSetup = { ...defaultPageSetup, margins: { ...defaultPageSetup.margins }, header: "", footer: "" };
  if (!sectPr) return ps;
  const pgSz = child(sectPr, "pgSz");
  if (pgSz) {
    let w = parseInt(wAttr(pgSz, "w") ?? "12240", 10) / 1440;
    let h = parseInt(wAttr(pgSz, "h") ?? "15840", 10) / 1440;
    const landscape = wAttr(pgSz, "orient") === "landscape" || w > h;
    if (landscape && w > h) [w, h] = [h, w];
    ps.orientation = landscape ? "landscape" : "portrait";
    let best: PaperSizeId = "letter";
    let bestD = Infinity;
    for (const [id, s] of Object.entries(PAPER_SIZES) as [PaperSizeId, { w: number; h: number }][]) {
      const d = Math.abs(s.w - w) + Math.abs(s.h - h);
      if (d < bestD) {
        bestD = d;
        best = id;
      }
    }
    ps.size = best;
  }
  const m = child(sectPr, "pgMar");
  if (m) {
    const inch = (v: string | null, d: number) => (v ? Math.round((Math.abs(parseInt(v, 10)) / 1440) * 100) / 100 : d);
    ps.margins = {
      top: inch(wAttr(m, "top"), 1),
      right: inch(wAttr(m, "right"), 1),
      bottom: inch(wAttr(m, "bottom"), 1),
      left: inch(wAttr(m, "left"), 1),
    };
  }
  ps.differentFirstPage = !!child(sectPr, "titlePg") && onOff(child(sectPr, "titlePg"));
  ps.header = headerFooterText(files, rels, sectPr, "header");
  ps.footer = headerFooterText(files, rels, sectPr, "footer");
  return ps;
}

function readComments(files: Files): CommentItem[] {
  const doc = parseXml(files, "word/comments.xml");
  if (!doc) return [];
  return Array.from(doc.getElementsByTagNameNS(W, "comment")).map((c) => ({
    id: `docx-${wAttr(c, "id")}`,
    author: wAttr(c, "author") ?? "Unknown",
    date: wAttr(c, "date") ?? new Date().toISOString(),
    text: Array.from(c.getElementsByTagNameNS(W, "p"))
      .map((p) => Array.from(p.getElementsByTagNameNS(W, "t")).map((t) => t.textContent).join(""))
      .join("\n"),
    quote: "",
    resolved: false,
    replies: [],
  }));
}

export function importDocx(bytes: Uint8Array): DocxImportResult {
  const files = unzipSync(bytes) as Files;
  const docXml = parseXml(files, "word/document.xml");
  if (!docXml) throw new Error("Not a Word document (word/document.xml is missing).");
  const rels = readRels(files, "word/_rels/document.xml.rels");
  const ctx: Ctx = { files, rels, numbering: readNumbering(files), styles: readStyles(files), openComments: new Set() };
  const bodyEl = docXml.getElementsByTagNameNS(W, "body")[0];
  const content = body(bodyEl, ctx);
  const sectPrs = bodyEl ? children(bodyEl, "sectPr") : [];
  const pageSetup = pageSetupFrom(sectPrs[sectPrs.length - 1] ?? null, files, rels);

  const comments = readComments(files);
  // Fill each comment's quoted text from the marks we placed.
  const quotes = new Map<string, string>();
  const walk = (n: JSONContent) => {
    if (n.type === "text") {
      for (const m of n.marks ?? []) {
        if (m.type === "comment") {
          const id = m.attrs?.id as string;
          quotes.set(id, (quotes.get(id) ?? "") + (n.text ?? ""));
        }
      }
    }
    n.content?.forEach(walk);
  };
  content.forEach(walk);
  comments.forEach((c) => (c.quote = (quotes.get(c.id) ?? "").slice(0, 120)));

  const core = parseXml(files, "docProps/core.xml");
  const title = core?.getElementsByTagName("dc:title")[0]?.textContent || null;

  // Default font from styles.xml applies through the editor's base style; record nothing per run.
  return {
    doc: { type: "doc", content: content.length ? content : [{ type: "paragraph" }] },
    pageSetup,
    comments,
    title,
  };
}
