import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { ChevronRight, ClipboardPaste, Copy, Loader2, Scissors, Sparkles, Wand2, X } from "lucide-react";
import { runCommand } from "../commands/registry";
import { acceptRewrite, closeRewrite, openCustomRewrite, rewriteRange, startRewrite, useRewrite } from "../rewrite/rewrite";
import { EDITS, TONES } from "../rewrite/tones";

interface MenuState {
  x: number;
  y: number;
  pos: number;
  hasText: boolean;
}

/** Right-click menu for the document: clipboard actions and "Rewrite in a style". */
export function EditorContextMenu({ editor }: { editor: Editor | null }) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [sub, setSub] = useState(false);
  const [subTop, setSubTop] = useState(-40);
  const ref = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);

  // Keep the style list on screen: shift it up when it would run past the bottom.
  useLayoutEffect(() => {
    if (!sub || !anchorRef.current || !subRef.current) return;
    const a = anchorRef.current.getBoundingClientRect();
    const h = subRef.current.offsetHeight;
    const maxTop = window.innerHeight - 8 - h - a.top;
    setSubTop(Math.max(8 - a.top, Math.min(-40, maxTop)));
  }, [sub]);

  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    const onContext = (e: MouseEvent) => {
      e.preventDefault();
      const hit = editor.view.posAtCoords({ left: e.clientX, top: e.clientY });
      const pos = hit ? hit.pos : editor.state.selection.from;
      const sel = editor.state.selection;
      // Right-clicking outside the selection moves the caret there, like other word processors.
      if (!sel.empty && (pos < sel.from || pos > sel.to)) editor.commands.setTextSelection(pos);
      else if (sel.empty) editor.commands.setTextSelection(pos);
      setSub(false);
      setMenu({ x: e.clientX, y: e.clientY, pos, hasText: !!rewriteRange(editor, pos) });
    };
    dom.addEventListener("contextmenu", onContext);
    return () => dom.removeEventListener("contextmenu", onContext);
  }, [editor]);

  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e instanceof MouseEvent && ref.current?.contains(e.target as Node)) return;
      setMenu(null);
    };
    window.addEventListener("mousedown", close, true);
    window.addEventListener("keydown", close, true);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("mousedown", close, true);
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  // Keep the menu on screen.
  const [place, setPlace] = useState<{ left: number; top: number; subLeft: boolean }>({ left: 0, top: 0, subLeft: false });
  useEffect(() => {
    if (!menu || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const left = Math.min(menu.x, window.innerWidth - r.width - 8);
    const top = Math.min(menu.y, window.innerHeight - r.height - 8);
    setPlace({ left: Math.max(8, left), top: Math.max(8, top), subLeft: left + r.width + 300 > window.innerWidth });
  }, [menu]);

  if (!menu || !editor) return null;
  const hasSelection = !editor.state.selection.empty;
  const run = (fn: () => void) => () => {
    setMenu(null);
    fn();
  };
  const pick = (id: string) => run(() => void startRewrite(id, menu.pos));

  return (
    <div ref={ref} className="ctx-menu menu" style={{ left: place.left, top: place.top }} role="menu" onContextMenu={(e) => e.preventDefault()}>
      <button className="menu-item" role="menuitem" disabled={!hasSelection} onClick={run(() => runCommand("edit.cut"))}>
        <Scissors size={14} /> Cut <span className="shortcut">Ctrl+X</span>
      </button>
      <button className="menu-item" role="menuitem" disabled={!hasSelection} onClick={run(() => runCommand("edit.copy"))}>
        <Copy size={14} /> Copy <span className="shortcut">Ctrl+C</span>
      </button>
      <button className="menu-item" role="menuitem" onClick={run(() => runCommand("edit.paste"))}>
        <ClipboardPaste size={14} /> Paste <span className="shortcut">Ctrl+V</span>
      </button>
      <div className="menu-sep" />
      <div ref={anchorRef} className="ctx-sub-anchor" onMouseEnter={() => setSub(true)} onMouseLeave={() => setSub(false)}>
        <button
          className="menu-item"
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={sub}
          disabled={!menu.hasText}
          title={menu.hasText ? "" : "Select some text, or right-click inside a paragraph"}
          onClick={() => setSub((v) => !v)}
        >
          <Wand2 size={14} /> {hasSelection ? "Rewrite selection" : "Rewrite paragraph"} <ChevronRight size={14} className="shortcut" />
        </button>
        {sub && menu.hasText ? (
          <div ref={subRef} className={`ctx-submenu menu ${place.subLeft ? "left" : ""}`} style={{ top: subTop }} role="menu">
            <div className="menu-label">Tone</div>
            {TONES.map((t) => (
              <button key={t.id} className="menu-item tone-item" role="menuitem" onClick={pick(t.id)}>
                <span>{t.label}</span>
                <span className="tone-hint">{t.hint}</span>
              </button>
            ))}
            <div className="menu-sep" />
            {EDITS.map((t) => (
              <button key={t.id} className="menu-item tone-item" role="menuitem" onClick={pick(t.id)}>
                <span>{t.label}</span>
                <span className="tone-hint">{t.hint}</span>
              </button>
            ))}
            <div className="menu-sep" />
            <button className="menu-item" role="menuitem" onClick={run(() => openCustomRewrite(menu.pos))}>
              <Sparkles size={14} /> Custom style…
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Shows the rewritten text as it streams in, with Replace / Insert below / Cancel. */
export function RewritePanel() {
  const r = useRewrite();
  const [custom, setCustom] = useState("");
  const [showOriginal, setShowOriginal] = useState(false);

  useEffect(() => {
    if (!r.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void closeRewrite();
      } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && r.status === "done") {
        e.preventDefault();
        acceptRewrite("replace");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [r.open, r.status]);

  if (!r.open) return null;
  const done = r.status === "done";
  const styles = [...TONES, ...EDITS];

  return (
    <div className="rewrite-panel" role="dialog" aria-label="Rewrite">
      <div className="rewrite-head">
        <Wand2 size={16} />
        <b>Rewrite</b>
        <select
          aria-label="Style"
          value={r.tone && r.tone.id !== "custom" ? r.tone.id : ""}
          onChange={(e) => e.target.value && void startRewrite(e.target.value)}
          disabled={r.status === "running"}
        >
          <option value="">{r.tone?.id === "custom" ? "Custom" : "Choose a style…"}</option>
          {styles.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>
        <span className="spacer" />
        <button className="btn" aria-label="Close" onClick={() => void closeRewrite()}>
          <X size={14} />
        </button>
      </div>

      {!r.tone || r.tone.id === "custom" ? (
        <form
          className="rewrite-custom"
          onSubmit={(e) => {
            e.preventDefault();
            if (custom.trim()) void startRewrite("custom", undefined, custom);
          }}
        >
          <input
            autoFocus
            placeholder="Describe the style, e.g. “confident but humble, for a board update”"
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
          />
          <button className="btn primary" type="submit" disabled={!custom.trim() || r.status === "running"}>
            Rewrite
          </button>
        </form>
      ) : null}

      <div className="rewrite-body" aria-live="polite">
        {r.status === "error" ? (
          <div className="rewrite-error">{r.error}</div>
        ) : r.status === "running" && !r.result ? (
          <div className="muted">
            <Loader2 size={14} className="spin" /> Rewriting{r.tone ? ` as ${r.tone.label}` : ""}… (the first time, the model can take a little while to load)
          </div>
        ) : r.result ? (
          <div className="rewrite-result">
            {r.result}
            {r.status === "running" ? <span className="rewrite-caret" /> : null}
          </div>
        ) : (
          <div className="muted">Pick a style above{r.tone?.id === "custom" || !r.tone ? ", or describe one" : ""}.</div>
        )}
      </div>

      <button className="rewrite-toggle" onClick={() => setShowOriginal((v) => !v)}>
        {showOriginal ? "Hide original" : "Show original"}
      </button>
      {showOriginal ? <div className="rewrite-original">{r.original}</div> : null}

      <div className="rewrite-foot">
        <span className="small muted">{r.engine ? `Using ${r.engine}` : ""}</span>
        <span className="spacer" />
        <button className="btn" onClick={() => void closeRewrite()}>
          {r.status === "running" ? "Stop" : "Cancel"}
        </button>
        <button className="btn" disabled={!done} onClick={() => acceptRewrite("below")}>
          Insert below
        </button>
        <button className="btn primary" disabled={!done} onClick={() => acceptRewrite("replace")} title="Ctrl+Enter">
          Replace
        </button>
      </div>
    </div>
  );
}
