import { useEffect, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { EditorContent } from "@tiptap/react";
import { DPI, getState, pageSizePx, setState, useStore } from "../state/store";
import type { PaginationStorage } from "../editor/extensions/Pagination";

const GAP = 24;

function fillTokens(t: string, page: number, pages: number, title: string): string {
  return t
    .replace(/\{PAGE\}/g, String(page))
    .replace(/\{PAGES\}/g, String(pages))
    .replace(/\{TITLE\}/g, title)
    .replace(/\{DATE\}/g, new Date().toLocaleDateString());
}

export function paginationOf(editor: Editor): PaginationStorage {
  return (editor.storage as unknown as { pagination: PaginationStorage }).pagination;
}

export function PageCanvas({ editor }: { editor: Editor }) {
  const ps = useStore((s) => s.pageSetup);
  const zoom = useStore((s) => s.zoom);
  const view = useStore((s) => s.view);
  const pageMode = useStore((s) => s.pageMode);
  const showMarks = useStore((s) => s.showMarks);
  const spellcheck = useStore((s) => s.spellcheck);
  const fileName = useStore((s) => s.fileName);
  const [pages, setPages] = useState(1);
  const scroller = useRef<HTMLDivElement>(null);

  const { w, h } = pageSizePx(ps);
  const m = useMemo(
    () => ({ top: ps.margins.top * DPI, right: ps.margins.right * DPI, bottom: ps.margins.bottom * DPI, left: ps.margins.left * DPI }),
    [ps.margins],
  );
  const paged = view === "print" || view === "focus";

  useEffect(() => {
    const st = paginationOf(editor);
    st.enabled = paged;
    st.bodyHeight = h - m.top - m.bottom;
    st.gapHeight = m.bottom + GAP + m.top;
    st.zoom = zoom;
    st.refresh();
  }, [editor, paged, h, m, zoom]);

  useEffect(() => {
    const onPaginate = () => {
      const n = paginationOf(editor).pageCount;
      setPages(n);
      const cur = paginationOf(editor).pageOfPos(editor.state.selection.from);
      const pi = getState().pageInfo;
      if (pi.total !== n || pi.current !== cur) setState({ pageInfo: { current: cur, total: n } });
    };
    const onSel = () => {
      const st = paginationOf(editor);
      const cur = st.enabled ? st.pageOfPos(editor.state.selection.from) : 1;
      const pi = getState().pageInfo;
      if (pi.current !== cur || pi.total !== st.pageCount) setState({ pageInfo: { current: cur, total: st.enabled ? st.pageCount : 1 } });
    };
    editor.on("paginate" as never, onPaginate);
    editor.on("selectionUpdate", onSel);
    return () => {
      editor.off("paginate" as never, onPaginate);
      editor.off("selectionUpdate", onSel);
    };
  }, [editor]);

  useEffect(() => {
    editor.setEditable(view !== "read");
  }, [editor, view]);

  useEffect(() => {
    editor.view.dom.setAttribute("spellcheck", spellcheck ? "true" : "false");
  }, [editor, spellcheck]);

  // Ctrl/Cmd + wheel zoom, like Word.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const z = getState().zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1);
      setState({ zoom: Math.min(5, Math.max(0.1, Math.round(z * 100) / 100)) });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const count = paged ? pages : 1;
  const totalH = count * h + (count - 1) * GAP;
  const header = (i: number) => (ps.differentFirstPage && i === 0 ? "" : fillTokens(ps.header, i + 1, count, fileName));
  const footer = (i: number) => (ps.differentFirstPage && i === 0 ? "" : fillTokens(ps.footer, i + 1, count, fileName));
  const openHF = () => setState({ dialog: "pageSetup", optionsTab: "headerFooter" });

  const viewClass = view === "web" || view === "read" ? "web-view" : "";
  return (
    <div
      ref={scroller}
      className={`scroller paper-${pageMode} ${viewClass} ${view === "read" ? "read-view" : ""} ${showMarks ? "show-marks" : ""}`}
      onMouseDown={(e) => {
        // Clicking the grey canvas below the text puts the cursor at the end, like Word.
        if (e.target === e.currentTarget) {
          e.preventDefault();
          editor.commands.focus("end");
        }
      }}
    >
      <div className="pages-zoom" style={{ width: viewClass ? undefined : w, height: viewClass ? undefined : totalH, zoom }}>
        <div className="page-content-filter">
          {paged
            ? Array.from({ length: count }, (_, i) => (
                <div key={i} className="sheet" style={{ top: i * (h + GAP), width: w, height: h }} aria-hidden="true" />
              ))
            : null}
          <div
            className="page-surface"
            style={
              viewClass
                ? undefined
                : { paddingTop: m.top, paddingLeft: m.left, paddingRight: m.right, width: w, minHeight: totalH }
            }
          >
            <EditorContent editor={editor} />
          </div>
          {paged
            ? Array.from({ length: count }, (_, i) => (
                <div key={`hf${i}`}>
                  <div
                    className="sheet-header"
                    style={{ top: i * (h + GAP) + Math.max(8, m.top / 2 - 10), height: 20, left: m.left, right: undefined, width: w - m.left - m.right }}
                    onDoubleClick={openHF}
                    title="Double-click to edit the header"
                  >
                    {header(i)}
                  </div>
                  <div
                    className="sheet-footer"
                    style={{ top: i * (h + GAP) + h - Math.max(28, m.bottom / 2 + 10), height: 20, left: m.left, width: w - m.left - m.right }}
                    onDoubleClick={openHF}
                    title="Double-click to edit the footer"
                  >
                    {footer(i)}
                  </div>
                </div>
              ))
            : null}
        </div>
      </div>
      <div className="print-running-header" />
      <div className="print-running-footer" />
    </div>
  );
}

/** Horizontal ruler: margins, tick marks and draggable paragraph indent markers. */
export function RulerBar({ editor }: { editor: Editor }) {
  const ps = useStore((s) => s.pageSetup);
  const zoom = useStore((s) => s.zoom);
  const ref = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const [, setTick] = useState(0);
  const { w } = pageSizePx(ps);
  const ml = ps.margins.left * DPI;
  const mr = ps.margins.right * DPI;
  const PT = DPI / 72;

  useEffect(() => {
    const sc = document.querySelector<HTMLElement>(".scroller");
    const page = () => document.querySelector<HTMLElement>(".pages-zoom");
    const update = () => {
      const r = ref.current?.getBoundingClientRect();
      const p = page()?.getBoundingClientRect();
      if (r && p) setOffset(p.left - r.left);
    };
    update();
    const ro = new ResizeObserver(update);
    if (sc) {
      ro.observe(sc);
      sc.addEventListener("scroll", update);
    }
    const onTr = () => setTick((t) => t + 1);
    editor.on("selectionUpdate", onTr);
    editor.on("transaction", onTr);
    const id = window.setTimeout(update, 50);
    return () => {
      ro.disconnect();
      sc?.removeEventListener("scroll", update);
      editor.off("selectionUpdate", onTr);
      editor.off("transaction", onTr);
      window.clearTimeout(id);
    };
  }, [editor, zoom, w]);

  const attrs = editor.isActive("heading") ? editor.getAttributes("heading") : editor.getAttributes("paragraph");
  const left = (attrs.indentLeft as number | null) ?? 0;
  const first = (attrs.indentFirst as number | null) ?? 0;
  const right = (attrs.indentRight as number | null) ?? 0;

  const drag = (kind: "first" | "left" | "right") => (e: React.MouseEvent) => {
    e.preventDefault();
    const rect = ref.current!.getBoundingClientRect();
    const toPt = (clientX: number) => {
      const x = (clientX - rect.left - offset) / zoom;
      return Math.round(((kind === "right" ? w - mr - x : x - ml) / PT) * 2) / 2;
    };
    const move = (ev: MouseEvent) => {
      const v = Math.max(kind === "first" ? -left : 0, toPt(ev.clientX));
      if (kind === "first") editor.commands.setParagraphFormat({ indentFirst: v - left || null });
      else if (kind === "left") editor.commands.setParagraphFormat({ indentLeft: v || null });
      else editor.commands.setParagraphFormat({ indentRight: v || null });
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      editor.commands.focus();
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const inches = Math.floor(w / DPI);
  const ticks: React.ReactNode[] = [];
  for (let i = 0; i <= inches * 8; i++) {
    const x = (i * DPI) / 8;
    const major = i % 8 === 0;
    const half = i % 4 === 0;
    ticks.push(<div key={i} className="ruler-tick" style={{ left: x * zoom, height: major ? 6 : half ? 5 : 3 }} />);
    if (major && i > 0) {
      const inch = Math.round((x - ml) / DPI);
      ticks.push(
        <div key={`n${i}`} className="ruler-num" style={{ left: x * zoom }}>
          {Math.abs(inch) || ""}
        </div>,
      );
    }
  }
  return (
    <div className="ruler" ref={ref} aria-hidden="true">
      <div className="ruler-track" style={{ left: offset, width: w * zoom }}>
        <div className="ruler-margin" style={{ left: 0, width: ml * zoom }} />
        <div className="ruler-margin" style={{ right: 0, width: mr * zoom }} />
        {ticks}
        <div className="ruler-marker first" title="First Line Indent" style={{ left: (ml + (left + first) * PT) * zoom }} onMouseDown={drag("first")} />
        <div className="ruler-marker left" title="Left Indent" style={{ left: (ml + left * PT) * zoom }} onMouseDown={drag("left")} />
        <div className="ruler-marker right" title="Right Indent" style={{ left: (w - mr - right * PT) * zoom }} onMouseDown={drag("right")} />
      </div>
    </div>
  );
}
