import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/**
 * Pagination engine v1 (block-level).
 *
 * Measures each top-level block, flows blocks into pages of `bodyHeight`, and inserts a
 * spacer widget before the first block of every new page. The spacer covers the rest of
 * the page, the bottom margin, the gap between sheets and the next top margin, so text
 * lands exactly inside the next sheet's body. Block heights never depend on spacers, so
 * the layout converges in one pass.
 *
 * Limits (planned for the Rust/WASM line-level engine, PLAN.md § 3.2): a single block
 * taller than a page is not split across pages; widow/orphan control is per block.
 */

export interface PageBreakInfo {
  pos: number;
  /** remaining body space on the page being closed, px */
  fill: number;
}

export interface PaginationStorage {
  enabled: boolean;
  bodyHeight: number;
  /** bottom margin + gap + top margin, px */
  gapHeight: number;
  zoom: number;
  pageCount: number;
  breaks: PageBreakInfo[];
  /** 1-based page number of a doc position */
  pageOfPos: (pos: number) => number;
  /** force re-measure (e.g. after page setup or zoom changes) */
  refresh: () => void;
}

export const paginationKey = new PluginKey<{ breaks: PageBreakInfo[]; deco: DecorationSet }>("pagination");

function buildDecorations(doc: Parameters<typeof DecorationSet.create>[0], breaks: PageBreakInfo[], gapHeight: number) {
  return DecorationSet.create(
    doc,
    breaks.map((b, i) =>
      Decoration.widget(
        b.pos,
        () => {
          const el = document.createElement("div");
          el.className = "page-gap";
          el.contentEditable = "false";
          el.style.height = `${b.fill + gapHeight}px`;
          el.setAttribute("data-page", String(i + 2));
          return el;
        },
        { side: -1, key: `pg-${i}-${Math.round(b.fill)}-${gapHeight}`, ignoreSelection: true },
      ),
    ),
  );
}

function sameBreaks(a: PageBreakInfo[], b: PageBreakInfo[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].pos !== b[i].pos || Math.abs(a[i].fill - b[i].fill) > 0.5) return false;
  }
  return true;
}

function measure(view: EditorView, st: PaginationStorage): PageBreakInfo[] {
  if (!st.enabled || st.bodyHeight <= 0) return [];
  const breaks: PageBreakInfo[] = [];
  const body = st.bodyHeight;
  const z = st.zoom || 1;
  let y = 0;
  let forceBreak = false;
  let prevKeepWithNext = false;
  let prevStart = -1;
  let prevH = 0;
  view.state.doc.forEach((node, offset) => {
    const dom = view.nodeDOM(offset);
    if (!(dom instanceof HTMLElement)) return;
    const cs = getComputedStyle(dom);
    const h = dom.getBoundingClientRect().height / z + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
    const wantsBreak = forceBreak || node.attrs.pageBreakBefore === true;
    if (wantsBreak && y > 0) {
      breaks.push({ pos: offset, fill: Math.max(0, body - y) });
      y = 0;
    } else if (y + h > body && y > 0) {
      // Keep with next: move the previous block (e.g. a heading) to the new page too.
      if (prevKeepWithNext && prevStart >= 0 && y - prevH > 0 && !breaks.some((b) => b.pos === prevStart)) {
        breaks.push({ pos: prevStart, fill: Math.max(0, body - (y - prevH)) });
        y = prevH;
      } else {
        breaks.push({ pos: offset, fill: Math.max(0, body - y) });
        y = 0;
      }
    }
    forceBreak = node.type.name === "pageBreak";
    prevKeepWithNext = node.type.name === "heading" || node.attrs.keepWithNext === true;
    prevStart = offset;
    prevH = h;
    y += h;
  });
  return breaks;
}

export const Pagination = Extension.create<Record<string, never>, PaginationStorage>({
  name: "pagination",

  addStorage() {
    return {
      enabled: true,
      bodyHeight: 864,
      gapHeight: 216,
      zoom: 1,
      pageCount: 1,
      breaks: [],
      pageOfPos: () => 1,
      refresh: () => {},
    };
  },

  addProseMirrorPlugins() {
    const storage = this.storage;
    const editor = this.editor;
    return [
      new Plugin({
        key: paginationKey,
        state: {
          init: () => ({ breaks: [] as PageBreakInfo[], deco: DecorationSet.empty }),
          apply(tr, value) {
            const meta = tr.getMeta(paginationKey) as PageBreakInfo[] | undefined;
            if (meta) return { breaks: meta, deco: buildDecorations(tr.doc, meta, storage.gapHeight) };
            if (!tr.docChanged) return value;
            return {
              breaks: value.breaks.map((b) => ({ ...b, pos: tr.mapping.map(b.pos, -1) })),
              deco: value.deco.map(tr.mapping, tr.doc),
            };
          },
        },
        props: {
          decorations: (state) => paginationKey.getState(state)?.deco,
        },
        view(view) {
          let raf = 0;
          let lastGap = storage.gapHeight;
          const run = () => {
            raf = 0;
            if (view.isDestroyed) return;
            const next = measure(view, storage);
            const cur = paginationKey.getState(view.state)?.breaks ?? [];
            const gapChanged = lastGap !== storage.gapHeight;
            lastGap = storage.gapHeight;
            if (!sameBreaks(cur, next) || gapChanged) {
              view.dispatch(view.state.tr.setMeta(paginationKey, next).setMeta("addToHistory", false));
            }
            storage.breaks = next;
            const count = next.length + 1;
            const changed = count !== storage.pageCount;
            storage.pageCount = count;
            if (changed || !sameBreaks(cur, next)) (editor as unknown as { emit: (e: string, d: unknown) => void }).emit("paginate", { pageCount: count });
          };
          const schedule = () => {
            if (!raf) raf = requestAnimationFrame(run);
          };
          storage.refresh = schedule;
          storage.pageOfPos = (pos: number) => {
            let page = 1;
            for (const b of storage.breaks) if (pos >= b.pos) page++;
            return page;
          };
          // Images change height when they finish loading.
          const onLoad = (e: Event) => {
            if ((e.target as HTMLElement).tagName === "IMG") schedule();
          };
          view.dom.addEventListener("load", onLoad, true);
          const ro = new ResizeObserver(schedule);
          ro.observe(view.dom);
          schedule();
          return {
            update: (_v, prev) => {
              if (prev.doc !== view.state.doc) schedule();
            },
            destroy: () => {
              cancelAnimationFrame(raf);
              ro.disconnect();
              view.dom.removeEventListener("load", onLoad, true);
            },
          };
        },
      }),
    ];
  },
});
