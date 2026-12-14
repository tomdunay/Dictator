import { Mark, Node, mergeAttributes } from "@tiptap/core";
import type { Editor } from "@tiptap/core";

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    pageBreak: { setPageBreak: () => ReturnType };
    comment: {
      setComment: (id: string) => ReturnType;
      unsetComment: (id: string) => ReturnType;
    };
    toc: { insertTableOfContents: () => ReturnType };
  }
}

/** Hard page break (Ctrl+Enter). Invisible in Print Layout: the pagination engine starts a new page after it. */
export const PageBreak = Node.create({
  name: "pageBreak",
  group: "block",
  atom: true,
  selectable: true,
  parseHTML() {
    return [
      { tag: 'div[data-type="page-break"]' },
      {
        tag: "br",
        getAttrs: (el) => ((el as HTMLElement).style.pageBreakBefore === "always" ? {} : false),
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-type": "page-break", class: "page-break" })];
  },
  addCommands() {
    return {
      setPageBreak:
        () =>
        ({ chain }) =>
          chain()
            .insertContent([{ type: this.name }, { type: "paragraph" }])
            .run(),
    };
  },
  addKeyboardShortcuts() {
    return { "Mod-Enter": () => this.editor.commands.setPageBreak() };
  },
});

/** Comment anchor: the comment bodies live in app state, keyed by id. */
export const CommentMark = Mark.create({
  name: "comment",
  inclusive: false,
  excludes: "",
  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (el) => el.getAttribute("data-comment-id"),
        renderHTML: (a) => ({ "data-comment-id": a.id }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-comment-id]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { class: "comment-anchor" }), 0];
  },
  addCommands() {
    return {
      setComment:
        (id) =>
        ({ commands }) =>
          commands.setMark(this.name, { id }),
      unsetComment:
        (id) =>
        ({ tr, state, dispatch }) => {
          const type = state.schema.marks.comment;
          state.doc.descendants((node, pos) => {
            node.marks.forEach((m) => {
              if (m.type === type && m.attrs.id === id) tr.removeMark(pos, pos + node.nodeSize, m);
            });
          });
          if (dispatch) dispatch(tr);
          return true;
        },
    };
  },
});

export interface HeadingEntry {
  level: number;
  text: string;
  pos: number;
}

export function collectHeadings(editor: Editor): HeadingEntry[] {
  const out: HeadingEntry[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      out.push({ level: node.attrs.level as number, text: node.textContent, pos });
      return false;
    }
    return node.type.name !== "tableOfContents";
  });
  return out;
}

/** Live table of contents: rebuilt from headings on every document change; click an entry to jump to it. */
export const TableOfContents = Node.create({
  name: "tableOfContents",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,
  parseHTML() {
    return [{ tag: 'div[data-type="toc"]' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-type": "toc", class: "toc" })];
  },
  addCommands() {
    return {
      insertTableOfContents:
        () =>
        ({ commands }) =>
          commands.insertContent({ type: this.name }),
    };
  },
  addNodeView() {
    return ({ editor }) => {
      const dom = document.createElement("div");
      dom.className = "toc";
      dom.setAttribute("data-type", "toc");
      dom.contentEditable = "false";
      const render = () => {
        const heads = collectHeadings(editor).filter((h) => h.level <= 3);
        dom.replaceChildren();
        const title = document.createElement("div");
        title.className = "toc-title";
        title.textContent = "Contents";
        dom.appendChild(title);
        if (heads.length === 0) {
          const e = document.createElement("div");
          e.className = "toc-empty";
          e.textContent = "No headings yet. Apply Heading 1–3 styles to build the table of contents.";
          dom.appendChild(e);
          return;
        }
        const pageOf = (pos: number): string => {
          const s = editor.storage as unknown as { pagination?: { pageOfPos?: (p: number) => number } };
          const p = s.pagination?.pageOfPos?.(pos);
          return p ? String(p) : "";
        };
        for (const h of heads) {
          const row = document.createElement("div");
          row.className = "toc-entry";
          row.style.paddingLeft = `${(h.level - 1) * 16}px`;
          const t = document.createElement("span");
          t.textContent = h.text || "(empty heading)";
          const dots = document.createElement("span");
          dots.className = "dots";
          const pg = document.createElement("span");
          pg.textContent = pageOf(h.pos);
          row.append(t, dots, pg);
          row.addEventListener("mousedown", (ev) => {
            ev.preventDefault();
            editor.chain().focus().setTextSelection(h.pos + 1).scrollIntoView().run();
          });
          dom.appendChild(row);
        }
      };
      let raf = 0;
      const schedule = () => {
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(render);
      };
      render();
      editor.on("update", schedule);
      editor.on("paginate" as never, schedule);
      return {
        dom,
        ignoreMutation: () => true,
        stopEvent: () => true,
        destroy: () => {
          cancelAnimationFrame(raf);
          editor.off("update", schedule);
          editor.off("paginate" as never, schedule);
        },
      };
    };
  },
});
