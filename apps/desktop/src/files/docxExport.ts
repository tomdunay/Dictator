import {
  AlignmentType,
  BorderStyle,
  CommentRangeEnd,
  CommentRangeStart,
  CommentReference,
  Document,
  ExternalHyperlink,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  PageBreak,
  PageNumber,
  PageOrientation,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableOfContents,
  TableRow,
  TextRun,
  UnderlineType,
  WidthType,
} from "docx";
import type { FileChild, IRunOptions, ParagraphChild } from "docx";
import type { JSONContent } from "@tiptap/core";
import type { CommentItem, PageSetup } from "../state/store";
import { DPI, PAPER_SIZES } from "../state/store";
import { dataUrlToBytes } from "./io";

const TWIP_PER_INCH = 1440;
const PT_TO_TWIP = 20;

type Mark = { type: string; attrs?: Record<string, unknown> };

/** "#rgb", "#rrggbb", "rgb(r,g,b)" or a CSS color name → "RRGGBB" */
export function toHex(color: unknown): string | undefined {
  if (typeof color !== "string" || !color) return undefined;
  let c = color.trim();
  if (!c.startsWith("#") && !c.startsWith("rgb")) {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return undefined;
    ctx.fillStyle = "#000";
    ctx.fillStyle = c;
    c = ctx.fillStyle;
  }
  if (c.startsWith("#")) {
    const h = c.slice(1);
    return (h.length === 3 ? [...h].map((x) => x + x).join("") : h.slice(0, 6)).toUpperCase();
  }
  const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/.exec(c);
  if (!m) return undefined;
  return [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("").toUpperCase();
}

/** "12pt" | "16px" | "12" → half-points */
function toHalfPoints(size: unknown): number | undefined {
  if (typeof size !== "string" && typeof size !== "number") return undefined;
  const s = String(size);
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return undefined;
  const pt = s.endsWith("px") ? n * 0.75 : n;
  return Math.round(pt * 2);
}

const HIGHLIGHT_NAMES: Record<string, string> = {
  FFFF00: "yellow",
  "00FF00": "green",
  "00FFFF": "cyan",
  FF00FF: "magenta",
  "0000FF": "blue",
  FF0000: "red",
};

interface Ctx {
  bodyWidthPx: number;
  commentIds: Map<string, number>;
  openComments: Set<string>;
  listInstance: number;
  imageSizes: Map<string, { w: number; h: number }>;
}

function runOptions(text: string, marks: Mark[] = []): IRunOptions {
  const o: Record<string, unknown> = { text };
  for (const m of marks) {
    const a = m.attrs ?? {};
    switch (m.type) {
      case "bold":
        o.bold = true;
        break;
      case "italic":
        o.italics = true;
        break;
      case "underline":
        o.underline = { type: UnderlineType.SINGLE };
        break;
      case "strike":
        o.strike = true;
        break;
      case "subscript":
        o.subScript = true;
        break;
      case "superscript":
        o.superScript = true;
        break;
      case "code":
        o.font = "Consolas";
        break;
      case "highlight": {
        const hex = toHex(a.color ?? "#FFFF00");
        if (hex && HIGHLIGHT_NAMES[hex]) o.highlight = HIGHLIGHT_NAMES[hex];
        else if (hex) o.shading = { type: ShadingType.CLEAR, fill: hex, color: "auto" };
        break;
      }
      case "link":
        o.style = "Hyperlink";
        break;
      case "textStyle": {
        const color = toHex(a.color);
        if (color) o.color = color;
        if (typeof a.fontFamily === "string" && a.fontFamily) o.font = a.fontFamily.split(",")[0].replace(/["']/g, "").trim();
        const hp = toHalfPoints(a.fontSize);
        if (hp) o.size = hp;
        const bg = toHex(a.backgroundColor);
        if (bg) o.shading = { type: ShadingType.CLEAR, fill: bg, color: "auto" };
        break;
      }
    }
  }
  return o as IRunOptions;
}

function commentMarkIds(marks: Mark[] = []): string[] {
  return marks.filter((m) => m.type === "comment" && typeof m.attrs?.id === "string").map((m) => m.attrs!.id as string);
}

function inlineChildren(node: JSONContent, ctx: Ctx, extraMarks: Mark[] = []): ParagraphChild[] {
  const out: ParagraphChild[] = [];
  for (const child of node.content ?? []) {
    const marks = [...extraMarks, ...((child.marks as Mark[]) ?? [])];
    // Comment ranges: open/close as the set of comment marks changes along the text.
    const ids = new Set(commentMarkIds(marks));
    for (const open of [...ctx.openComments]) {
      if (!ids.has(open)) {
        const n = ctx.commentIds.get(open);
        if (n != null) out.push(new CommentRangeEnd(n), new TextRun({ children: [new CommentReference(n)] }));
        ctx.openComments.delete(open);
      }
    }
    for (const id of ids) {
      if (!ctx.openComments.has(id) && ctx.commentIds.has(id)) {
        out.push(new CommentRangeStart(ctx.commentIds.get(id)!));
        ctx.openComments.add(id);
      }
    }

    if (child.type === "text") {
      const link = marks.find((m) => m.type === "link");
      const run = new TextRun(runOptions(child.text ?? "", marks));
      if (link && typeof link.attrs?.href === "string") {
        out.push(new ExternalHyperlink({ link: link.attrs.href, children: [run] }));
      } else out.push(run);
    } else if (child.type === "hardBreak") {
      out.push(new TextRun({ text: "", break: 1 }));
    } else if (child.type === "image") {
      const img = imageRun(child, ctx);
      if (img) out.push(img);
    }
  }
  return out;
}

function imageRun(node: JSONContent, ctx: Ctx): ImageRun | null {
  const src = node.attrs?.src as string | undefined;
  if (!src) return null;
  const parsed = dataUrlToBytes(src);
  if (!parsed) return null;
  const type = parsed.mime.includes("png")
    ? "png"
    : parsed.mime.includes("jpeg") || parsed.mime.includes("jpg")
      ? "jpg"
      : parsed.mime.includes("gif")
        ? "gif"
        : parsed.mime.includes("bmp")
          ? "bmp"
          : null;
  if (!type) return null;
  const known = ctx.imageSizes.get(src) ?? { w: 400, h: 300 };
  let w = Number(node.attrs?.width) || known.w;
  let h = Number(node.attrs?.height) || known.h;
  if (w > ctx.bodyWidthPx) {
    h = Math.round((h * ctx.bodyWidthPx) / w);
    w = Math.round(ctx.bodyWidthPx);
  }
  return new ImageRun({
    type,
    data: parsed.bytes,
    transformation: { width: w, height: h },
    altText: { name: "Picture", description: String(node.attrs?.alt ?? ""), title: String(node.attrs?.title ?? "") },
  });
}

function paragraphProps(node: JSONContent) {
  const a = node.attrs ?? {};
  const align = a.textAlign as string | undefined;
  const alignment =
    align === "center"
      ? AlignmentType.CENTER
      : align === "right"
        ? AlignmentType.RIGHT
        : align === "justify"
          ? AlignmentType.JUSTIFIED
          : undefined;
  const indent: Record<string, number> = {};
  if (a.indentLeft) indent.left = Math.round(Number(a.indentLeft) * PT_TO_TWIP);
  if (a.indentRight) indent.right = Math.round(Number(a.indentRight) * PT_TO_TWIP);
  if (a.indentFirst) {
    const v = Math.round(Number(a.indentFirst) * PT_TO_TWIP);
    if (v >= 0) indent.firstLine = v;
    else indent.hanging = -v;
  }
  const spacing: Record<string, unknown> = {};
  if (a.spaceBefore != null) spacing.before = Math.round(Number(a.spaceBefore) * PT_TO_TWIP);
  if (a.spaceAfter != null) spacing.after = Math.round(Number(a.spaceAfter) * PT_TO_TWIP);
  if (a.lineHeight) spacing.line = Math.round(Number(a.lineHeight) * 240);
  return {
    alignment,
    indent: Object.keys(indent).length ? indent : undefined,
    spacing: Object.keys(spacing).length ? spacing : undefined,
    keepNext: a.keepWithNext ? true : undefined,
    pageBreakBefore: a.pageBreakBefore ? true : undefined,
  };
}

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
];

function blocks(nodes: JSONContent[] | undefined, ctx: Ctx, list?: { ref: string; level: number; instance: number }): FileChild[] {
  const out: FileChild[] = [];
  for (const node of nodes ?? []) {
    switch (node.type) {
      case "paragraph": {
        const style = node.attrs?.styleName as string | undefined;
        out.push(
          new Paragraph({
            ...paragraphProps(node),
            heading: style === "title" ? HeadingLevel.TITLE : undefined,
            style: style === "subtitle" ? "Subtitle" : undefined,
            children: inlineChildren(node, ctx),
          }),
        );
        break;
      }
      case "heading": {
        const lvl = Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1)));
        out.push(new Paragraph({ ...paragraphProps(node), heading: HEADINGS[lvl - 1], children: inlineChildren(node, ctx) }));
        break;
      }
      case "bulletList":
      case "orderedList":
      case "taskList": {
        const ref = node.type === "orderedList" ? "numbers" : "bullets";
        const level = list ? Math.min(8, list.level + 1) : 0;
        const instance = list && list.ref === ref ? list.instance : ++ctx.listInstance;
        for (const item of node.content ?? []) {
          const checked = node.type === "taskList" ? (item.attrs?.checked ? "☒ " : "☐ ") : "";
          let first = true;
          for (const sub of item.content ?? []) {
            if (sub.type === "paragraph") {
              const children = inlineChildren(sub, ctx);
              if (checked && first) children.unshift(new TextRun(checked));
              out.push(
                new Paragraph({
                  ...paragraphProps(sub),
                  numbering: node.type === "taskList" || !first ? undefined : { reference: ref, level, instance },
                  indent: node.type === "taskList" || !first ? { left: 720 * (level + 1) } : undefined,
                  children,
                }),
              );
              first = false;
            } else {
              out.push(...blocks([sub], ctx, { ref, level, instance }));
            }
          }
        }
        break;
      }
      case "blockquote":
        for (const p of node.content ?? []) {
          out.push(
            new Paragraph({
              indent: { left: 720, right: 720 },
              border: { left: { style: BorderStyle.SINGLE, size: 12, color: "B4C6E7", space: 8 } },
              children: inlineChildren(p, ctx, [{ type: "italic" }]),
            }),
          );
        }
        break;
      case "codeBlock": {
        const lines = (node.content ?? []).map((c) => c.text ?? "").join("").split("\n");
        out.push(
          new Paragraph({
            shading: { type: ShadingType.CLEAR, fill: "F3F3F3", color: "auto" },
            children: lines.map((l, i) => new TextRun({ text: l, font: "Consolas", size: 20, break: i ? 1 : 0 })),
          }),
        );
        break;
      }
      case "horizontalRule":
        out.push(new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: "A6A6A6", space: 1 } }, children: [] }));
        break;
      case "pageBreak":
        out.push(new Paragraph({ children: [new PageBreak()] }));
        break;
      case "tableOfContents":
        out.push(new TableOfContents("Contents", { hyperlink: true, headingStyleRange: "1-3" }));
        break;
      case "image": {
        const img = imageRun(node, ctx);
        if (img) out.push(new Paragraph({ children: [img] }));
        break;
      }
      case "table":
        out.push(table(node, ctx));
        break;
      default:
        if (node.content) out.push(...blocks(node.content, ctx));
    }
  }
  return out;
}

function table(node: JSONContent, ctx: Ctx): Table {
  const rows = (node.content ?? []).map((row) => {
    const isHeader = (row.content ?? []).every((c) => c.type === "tableHeader");
    return new TableRow({
      tableHeader: isHeader,
      children: (row.content ?? []).map((cell) => {
        const children = blocks(cell.content, ctx);
        return new TableCell({
          columnSpan: Number(cell.attrs?.colspan) > 1 ? Number(cell.attrs?.colspan) : undefined,
          rowSpan: Number(cell.attrs?.rowspan) > 1 ? Number(cell.attrs?.rowspan) : undefined,
          shading: cell.type === "tableHeader" ? { type: ShadingType.CLEAR, fill: "DFE7F5", color: "auto" } : undefined,
          children: (children.length ? children : [new Paragraph({ children: [] })]) as (Paragraph | Table)[],
        });
      }),
    });
  });
  return new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows });
}

function headerFooterParagraph(template: string, title: string): Paragraph {
  const children: ParagraphChild[] = [];
  const parts = template.split(/(\{PAGE\}|\{PAGES\}|\{TITLE\}|\{DATE\})/);
  for (const p of parts) {
    if (!p) continue;
    if (p === "{PAGE}") children.push(new TextRun({ children: [PageNumber.CURRENT], size: 18, color: "595959" }));
    else if (p === "{PAGES}") children.push(new TextRun({ children: [PageNumber.TOTAL_PAGES], size: 18, color: "595959" }));
    else if (p === "{TITLE}") children.push(new TextRun({ text: title, size: 18, color: "595959" }));
    else if (p === "{DATE}") children.push(new TextRun({ text: new Date().toLocaleDateString(), size: 18, color: "595959" }));
    else children.push(new TextRun({ text: p, size: 18, color: "595959" }));
  }
  return new Paragraph({ alignment: AlignmentType.CENTER, children });
}

async function measureImages(doc: JSONContent): Promise<Map<string, { w: number; h: number }>> {
  const srcs = new Set<string>();
  const walk = (n: JSONContent) => {
    if (n.type === "image" && typeof n.attrs?.src === "string") srcs.add(n.attrs.src);
    n.content?.forEach(walk);
  };
  walk(doc);
  const map = new Map<string, { w: number; h: number }>();
  await Promise.all(
    [...srcs].map(
      (src) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => {
            map.set(src, { w: img.naturalWidth, h: img.naturalHeight });
            resolve();
          };
          img.onerror = () => resolve();
          img.src = src;
        }),
    ),
  );
  return map;
}

export async function exportDocx(
  doc: JSONContent,
  opts: { pageSetup: PageSetup; comments: CommentItem[]; title: string; author: string },
): Promise<Uint8Array> {
  const ps = opts.pageSetup;
  const paper = PAPER_SIZES[ps.size];
  const portrait = ps.orientation === "portrait";
  const bodyWidthIn = (portrait ? paper.w : paper.h) - ps.margins.left - ps.margins.right;

  // Word keeps resolved comments too (marked done), so export them all.
  const live = opts.comments;
  const commentIds = new Map<string, number>(live.map((c, i) => [c.id, i]));
  const ctx: Ctx = {
    bodyWidthPx: bodyWidthIn * DPI,
    commentIds,
    openComments: new Set(),
    listInstance: 0,
    imageSizes: await measureImages(doc),
  };
  const children = blocks(doc.content, ctx);
  // Close any comment range still open at the end of the document.
  if (ctx.openComments.size) {
    const tail: ParagraphChild[] = [];
    for (const id of ctx.openComments) {
      const n = commentIds.get(id)!;
      tail.push(new CommentRangeEnd(n), new TextRun({ children: [new CommentReference(n)] }));
    }
    children.push(new Paragraph({ children: tail }));
  }

  const levels = (format: (typeof LevelFormat)[keyof typeof LevelFormat], texts: string[]) =>
    Array.from({ length: 9 }, (_, i) => ({
      level: i,
      format,
      text: format === LevelFormat.BULLET ? texts[i % texts.length] : `%${i + 1}.`,
      alignment: AlignmentType.LEFT,
      style: { paragraph: { indent: { left: 720 * (i + 1), hanging: 360 } } },
    }));

  const document = new Document({
    creator: opts.author,
    title: opts.title,
    features: { updateFields: true },
    styles: {
      default: { document: { run: { font: "Calibri", size: 22 }, paragraph: { spacing: { after: 160, line: 276 } } } },
      paragraphStyles: [
        { id: "Subtitle", name: "Subtitle", basedOn: "Normal", next: "Normal", run: { size: 26, color: "5A5A5A" } },
      ],
    },
    numbering: {
      config: [
        { reference: "bullets", levels: levels(LevelFormat.BULLET, ["•", "◦", "▪"]) },
        {
          reference: "numbers",
          levels: Array.from({ length: 9 }, (_, i) => ({
            level: i,
            format: [LevelFormat.DECIMAL, LevelFormat.LOWER_LETTER, LevelFormat.LOWER_ROMAN][i % 3],
            text: `%${i + 1}.`,
            alignment: AlignmentType.LEFT,
            style: { paragraph: { indent: { left: 720 * (i + 1), hanging: 360 } } },
          })),
        },
      ],
    },
    comments: {
      children: live.map((c) => ({
        id: commentIds.get(c.id)!,
        author: c.author,
        initials: c.author
          .split(/\s+/)
          .map((w) => w[0] ?? "")
          .join("")
          .toUpperCase(),
        date: new Date(c.date),
        children: [
          new Paragraph({ children: [new TextRun(c.text)] }),
          ...c.replies.map((r) => new Paragraph({ children: [new TextRun({ text: `${r.author}: `, bold: true }), new TextRun(r.text)] })),
        ],
      })),
    },
    sections: [
      {
        properties: {
          titlePage: ps.differentFirstPage,
          page: {
            size: {
              width: Math.round(paper.w * TWIP_PER_INCH),
              height: Math.round(paper.h * TWIP_PER_INCH),
              orientation: portrait ? PageOrientation.PORTRAIT : PageOrientation.LANDSCAPE,
            },
            margin: {
              top: Math.round(ps.margins.top * TWIP_PER_INCH),
              right: Math.round(ps.margins.right * TWIP_PER_INCH),
              bottom: Math.round(ps.margins.bottom * TWIP_PER_INCH),
              left: Math.round(ps.margins.left * TWIP_PER_INCH),
            },
          },
        },
        headers: ps.header
          ? {
              default: new Header({ children: [headerFooterParagraph(ps.header, opts.title)] }),
              first: ps.differentFirstPage ? new Header({ children: [new Paragraph({ children: [] })] }) : undefined,
            }
          : undefined,
        footers: ps.footer
          ? {
              default: new Footer({ children: [headerFooterParagraph(ps.footer, opts.title)] }),
              first: ps.differentFirstPage ? new Footer({ children: [new Paragraph({ children: [] })] }) : undefined,
            }
          : undefined,
        children: children.length ? children : [new Paragraph({ children: [] })],
      },
    ],
  });

  const blob = await Packer.toBlob(document);
  return new Uint8Array(await blob.arrayBuffer());
}
