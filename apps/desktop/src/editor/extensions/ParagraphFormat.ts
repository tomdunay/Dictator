import { Extension } from "@tiptap/core";

/** Paragraph-level formatting shared by paragraphs and headings, mirroring Word's paragraph properties. */
export interface ParagraphAttrs {
  /** points */
  indentLeft: number | null;
  indentRight: number | null;
  /** first-line indent in points; negative = hanging indent */
  indentFirst: number | null;
  spaceBefore: number | null;
  spaceAfter: number | null;
  /** unitless multiple, e.g. 1, 1.15, 1.5, 2 */
  lineHeight: number | null;
  /** "title" | "subtitle" (Word's Title/Subtitle styles on top of a paragraph) */
  styleName: string | null;
  keepWithNext: boolean | null;
  pageBreakBefore: boolean | null;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    paragraphFormat: {
      setParagraphFormat: (attrs: Partial<ParagraphAttrs>) => ReturnType;
      indentParagraph: () => ReturnType;
      outdentParagraph: () => ReturnType;
    };
  }
}

const TYPES = ["paragraph", "heading"];
const INDENT_STEP = 36; // 0.5 inch in points

function num(v: string | null | undefined): number | null {
  if (v == null || v === "") return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

export const ParagraphFormat = Extension.create({
  name: "paragraphFormat",

  addGlobalAttributes() {
    return [
      {
        types: TYPES,
        attributes: {
          indentLeft: {
            default: null,
            parseHTML: (el) => num(el.style.marginLeft?.replace("pt", "")),
            renderHTML: (a) => (a.indentLeft ? { style: `margin-left:${a.indentLeft}pt` } : {}),
          },
          indentRight: {
            default: null,
            parseHTML: (el) => num(el.style.marginRight?.replace("pt", "")),
            renderHTML: (a) => (a.indentRight ? { style: `margin-right:${a.indentRight}pt` } : {}),
          },
          indentFirst: {
            default: null,
            parseHTML: (el) => num(el.style.textIndent?.replace("pt", "")),
            renderHTML: (a) => (a.indentFirst ? { style: `text-indent:${a.indentFirst}pt` } : {}),
          },
          spaceBefore: {
            default: null,
            parseHTML: (el) => num(el.style.marginTop?.replace("pt", "")),
            renderHTML: (a) => (a.spaceBefore != null ? { style: `margin-top:${a.spaceBefore}pt` } : {}),
          },
          spaceAfter: {
            default: null,
            parseHTML: (el) => num(el.style.marginBottom?.replace("pt", "")),
            renderHTML: (a) => (a.spaceAfter != null ? { style: `margin-bottom:${a.spaceAfter}pt` } : {}),
          },
          lineHeight: {
            default: null,
            parseHTML: (el) => num(el.style.lineHeight),
            renderHTML: (a) => (a.lineHeight ? { style: `line-height:${a.lineHeight}` } : {}),
          },
          styleName: {
            default: null,
            parseHTML: (el) => el.getAttribute("data-style"),
            renderHTML: (a) => (a.styleName ? { "data-style": a.styleName, class: a.styleName } : {}),
          },
          keepWithNext: {
            default: null,
            parseHTML: (el) => (el.getAttribute("data-keep-next") === "true" ? true : null),
            renderHTML: (a) => (a.keepWithNext ? { "data-keep-next": "true" } : {}),
          },
          pageBreakBefore: {
            default: null,
            parseHTML: (el) => (el.style.breakBefore === "page" ? true : null),
            renderHTML: (a) => (a.pageBreakBefore ? { style: "break-before:page", "data-break-before": "true" } : {}),
          },
        },
      },
    ];
  },

  addCommands() {
    return {
      setParagraphFormat:
        (attrs) =>
        ({ tr, state, dispatch }) => {
          const { from, to } = state.selection;
          let changed = false;
          state.doc.nodesBetween(from, to, (node, pos) => {
            if (TYPES.includes(node.type.name)) {
              tr.setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs });
              changed = true;
            }
          });
          if (changed && dispatch) dispatch(tr);
          return changed;
        },
      indentParagraph:
        () =>
        ({ editor, commands }) => {
          if (editor.isActive("listItem")) return commands.sinkListItem("listItem");
          if (editor.isActive("taskItem")) return commands.sinkListItem("taskItem");
          const cur = (editor.getAttributes("paragraph").indentLeft as number | null) ?? 0;
          return commands.setParagraphFormat({ indentLeft: cur + INDENT_STEP });
        },
      outdentParagraph:
        () =>
        ({ editor, commands }) => {
          if (editor.isActive("listItem")) return commands.liftListItem("listItem");
          if (editor.isActive("taskItem")) return commands.liftListItem("taskItem");
          const cur = (editor.getAttributes("paragraph").indentLeft as number | null) ?? 0;
          const next = Math.max(0, cur - INDENT_STEP);
          return commands.setParagraphFormat({ indentLeft: next || null });
        },
    };
  },
});
