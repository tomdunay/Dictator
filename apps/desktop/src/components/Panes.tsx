import { useEffect, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { Check, Mic, MicOff, Search, Trash2, X, Save, Undo2, Redo2, FileText, Globe, BookOpen, Loader2, Minus, Square } from "lucide-react";
import { isTauri } from "../files/io";
import { allCommands, formatShortcut, isMac, runCommand } from "../commands/registry";
import { collectHeadings } from "../editor/extensions/Blocks";
import type { HeadingEntry } from "../editor/extensions/Blocks";
import { searchKey } from "../editor/extensions/SearchReplace";
import { getState, setState, useStore } from "../state/store";
import type { CommentItem } from "../state/store";
import { useEditorTick } from "../ribbon/controls";

/* ---------------- Navigation pane ---------------- */

export function NavPane({ editor }: { editor: Editor }) {
  const [heads, setHeads] = useState<HeadingEntry[]>([]);
  const [query, setQuery] = useState("");
  const tick = useEditorTick();
  useEffect(() => {
    const update = () => setHeads(collectHeadings(editor));
    update();
    editor.on("update", update);
    return () => {
      editor.off("update", update);
    };
  }, [editor]);
  const sel = editor.state.selection.from;
  const current = useMemo(() => {
    let c = -1;
    heads.forEach((h, i) => {
      if (h.pos <= sel) c = i;
    });
    return c;
  }, [heads, sel, tick]);
  const st = searchKey.getState(editor.state);
  return (
    <aside className="side-pane" aria-label="Navigation">
      <div className="pane-header">
        Navigation
        <button className="btn" aria-label="Close navigation pane" onClick={() => setState({ showNav: false })}>
          <X size={14} />
        </button>
      </div>
      <div style={{ padding: 8, display: "flex", gap: 6, alignItems: "center" }}>
        <Search size={14} className="muted" />
        <input
          className="input"
          style={{ flex: 1 }}
          placeholder="Search document"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            editor.commands.setSearch({ query: e.target.value });
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") editor.commands[e.shiftKey ? "findPrevious" : "findNext"]();
            if (e.key === "Escape") {
              setQuery("");
              editor.commands.clearSearch();
            }
          }}
        />
      </div>
      {query ? (
        <div className="small muted" style={{ padding: "0 10px 6px" }}>
          {st?.error ? `Invalid pattern: ${st.error}` : `${st?.results.length ?? 0} result(s)`}
        </div>
      ) : null}
      <div className="pane-body">
        {heads.length === 0 ? (
          <div className="muted small" style={{ padding: 8 }}>
            Create an interactive outline of your document: apply Heading styles to your titles and they appear here.
          </div>
        ) : (
          heads.map((h, i) => (
            <button
              key={`${h.pos}-${i}`}
              className={`nav-item ${i === current ? "current" : ""}`}
              style={{ paddingLeft: 6 + (h.level - 1) * 14, fontWeight: h.level === 1 ? 600 : 400 }}
              onClick={() => editor.chain().focus().setTextSelection(h.pos + 1).scrollIntoView().run()}
            >
              {h.text || <i className="muted">(empty heading)</i>}
            </button>
          ))
        )}
      </div>
    </aside>
  );
}

/* ---------------- Comments pane ---------------- */

function activeCommentIds(editor: Editor): Set<string> {
  const ids = new Set<string>();
  const { $from } = editor.state.selection;
  for (const m of $from.marks()) if (m.type.name === "comment") ids.add(m.attrs.id as string);
  return ids;
}

function updateComment(id: string, patch: Partial<CommentItem>) {
  setState((s) => ({ comments: s.comments.map((c) => (c.id === id ? { ...c, ...patch } : c)), dirty: true }));
}

function scrollToComment(editor: Editor, id: string) {
  let pos: number | null = null;
  editor.state.doc.descendants((node, p) => {
    if (pos != null) return false;
    if (node.marks.some((m) => m.type.name === "comment" && m.attrs.id === id)) pos = p;
    return true;
  });
  if (pos != null) editor.chain().focus().setTextSelection(pos).scrollIntoView().run();
}

export function CommentsPane({ editor }: { editor: Editor }) {
  const comments = useStore((s) => s.comments);
  const author = useStore((s) => s.author);
  useEditorTick();
  const active = activeCommentIds(editor);
  const [replyFor, setReplyFor] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  return (
    <aside className="side-pane right" aria-label="Comments">
      <div className="pane-header">
        Comments ({comments.length})
        <button className="btn" aria-label="Close comments" onClick={() => setState({ showComments: false })}>
          <X size={14} />
        </button>
      </div>
      <div className="pane-body">
        {comments.length === 0 ? <div className="muted small" style={{ padding: 8 }}>No comments yet. Select text and press Ctrl+Alt+M.</div> : null}
        {comments.map((c) => (
          <div key={c.id} className={`comment-card ${active.has(c.id) ? "active" : ""} ${c.resolved ? "resolved" : ""}`} onClick={() => scrollToComment(editor, c.id)}>
            <div className="comment-meta">
              <b style={{ color: "var(--text-primary)" }}>{c.author}</b>
              <span>{new Date(c.date).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}</span>
            </div>
            {c.quote ? <div className="comment-quote">{c.quote}</div> : null}
            {c.text === "" ? (
              <textarea
                className="input"
                data-comment-input={c.id}
                rows={2}
                style={{ width: "100%" }}
                placeholder="Write a comment, Enter to post"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    const v = e.currentTarget.value.trim();
                    if (v) updateComment(c.id, { text: v });
                  }
                  if (e.key === "Escape") {
                    editor.commands.unsetComment(c.id);
                    setState((s) => ({ comments: s.comments.filter((x) => x.id !== c.id) }));
                  }
                }}
              />
            ) : (
              <div style={{ whiteSpace: "pre-wrap" }}>{c.text}</div>
            )}
            {c.replies.map((r, i) => (
              <div key={i} className="comment-reply">
                <div className="comment-meta">
                  <b style={{ color: "var(--text-primary)" }}>{r.author}</b>
                  <span>{new Date(r.date).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}</span>
                </div>
                <div style={{ whiteSpace: "pre-wrap" }}>{r.text}</div>
              </div>
            ))}
            {replyFor === c.id ? (
              <textarea
                className="input"
                rows={2}
                autoFocus
                style={{ width: "100%", marginTop: 6 }}
                placeholder="Reply, Enter to post"
                value={reply}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setReply(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    if (reply.trim()) updateComment(c.id, { replies: [...c.replies, { author, date: new Date().toISOString(), text: reply.trim() }] });
                    setReply("");
                    setReplyFor(null);
                  }
                  if (e.key === "Escape") setReplyFor(null);
                }}
              />
            ) : null}
            <div className="row" style={{ marginTop: 6, gap: 2 }} onClick={(e) => e.stopPropagation()}>
              <button className="btn small" onClick={() => setReplyFor(c.id)}>
                Reply
              </button>
              <button className="btn small" onClick={() => updateComment(c.id, { resolved: !c.resolved })}>
                <Check size={12} /> {c.resolved ? "Reopen" : "Resolve"}
              </button>
              <button
                className="btn small danger"
                aria-label="Delete comment"
                onClick={() => {
                  editor.commands.unsetComment(c.id);
                  setState((s) => ({ comments: s.comments.filter((x) => x.id !== c.id), dirty: true }));
                }}
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>
        ))}
      </div>
    </aside>
  );
}

/* ---------------- Title bar ---------------- */

export function TitleBar() {
  const name = useStore((s) => s.fileName);
  const dirty = useStore((s) => s.dirty);
  useEditorTick();
  useEffect(() => {
    const t = `${dirty ? "• " : ""}${name} — Dictator`;
    document.title = t;
    // Keeps the taskbar / Dock label in step with the document.
    if (isTauri()) void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().setTitle(t)).catch(() => {});
  }, [name, dirty]);
  const native = isTauri();
  const win = (fn: "minimize" | "toggleMaximize" | "close") => () =>
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow()[fn]());
  return (
    <header className={`titlebar ${native && isMac ? "mac" : ""}`} data-tauri-drag-region>
      <div className="brand">
        <Mic size={16} /> Dictator
      </div>
      <div className="qat" aria-label="Quick Access Toolbar">
        {[
          ["file.save", Save],
          ["edit.undo", Undo2],
          ["edit.redo", Redo2],
        ].map(([id, Icon]) => {
          const I = Icon as typeof Save;
          const c = allCommands().find((x) => x.id === id);
          return (
            <button
              key={id as string}
              className="btn"
              title={`${c?.label} (${formatShortcut(c?.shortcut)})`}
              aria-label={c?.label}
              disabled={c?.isEnabled ? !c.isEnabled() : false}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runCommand(id as string)}
            >
              <I size={15} />
            </button>
          );
        })}
      </div>
      <div className="doc-title" data-tauri-drag-region>
        {name}
        {dirty ? " •" : ""} — Dictator
      </div>
      <button className="btn" title="Command Palette (Ctrl+Shift+P)" onClick={() => setState({ palette: true })}>
        <span className="small muted">Search commands</span> <kbd>{formatShortcut("Mod-Shift-P")}</kbd>
      </button>
      {native && !isMac ? (
        <div className="win-controls">
          <button aria-label="Minimize" title="Minimize" onClick={win("minimize")}>
            <Minus size={14} />
          </button>
          <button aria-label="Maximize" title="Maximize" onClick={win("toggleMaximize")}>
            <Square size={12} />
          </button>
          <button className="close" aria-label="Close" title="Close" onClick={win("close")}>
            <X size={15} />
          </button>
        </div>
      ) : null}
    </header>
  );
}

/* ---------------- Status bar ---------------- */

export function StatusBar({ editor }: { editor: Editor }) {
  const page = useStore((s) => s.pageInfo);
  const zoom = useStore((s) => s.zoom);
  const view = useStore((s) => s.view);
  const dict = useStore((s) => s.dictation);
  const spell = useStore((s) => s.spellcheck);
  const [counts, setCounts] = useState({ words: 0, chars: 0 });
  useEffect(() => {
    let t = 0;
    const update = () => {
      window.clearTimeout(t);
      t = window.setTimeout(() => {
        const cc = (editor.storage as unknown as { characterCount: { words: () => number; characters: () => number } }).characterCount;
        setCounts({ words: cc.words(), chars: cc.characters() });
      }, 150);
    };
    update();
    editor.on("update", update);
    return () => {
      editor.off("update", update);
      window.clearTimeout(t);
    };
  }, [editor]);
  const listening = dict.status === "listening" || dict.status === "processing" || dict.status === "starting";
  return (
    <footer className="statusbar">
      <span className="sb-item">
        Page {page.current} of {page.total}
      </span>
      <button className="sb-item" onClick={() => runCommand("review.wordCount")} title="Word Count">
        {counts.words.toLocaleString()} words
      </button>
      <span className="sb-item">{counts.chars.toLocaleString()} characters</span>
      <button className="sb-item" onClick={() => runCommand("review.spellcheck")} title="Toggle spell check">
        {spell ? "Spelling: on" : "Spelling: off"}
      </button>
      <span className="sb-item">English (United States)</span>
      <div className="spacer" />
      <button className="sb-item" onClick={() => runCommand("dictation.toggle")} title="Dictate (Ctrl+Shift+D)">
        <span className={`mic-dot ${listening ? "on" : ""}`} />
        {dict.status === "error"
          ? "Dictation error"
          : listening
            ? `${dict.status === "processing" ? "Understanding…" : "Listening"} · ${dict.engine}`
            : "Dictation off"}
      </button>
      <button className={`sb-item ${view === "read" ? "active" : ""}`} title="Read Mode" onClick={() => runCommand("view.read")}>
        <BookOpen size={13} />
      </button>
      <button className="sb-item" title="Print Layout" onClick={() => runCommand("view.print")}>
        <FileText size={13} />
      </button>
      <button className="sb-item" title="Web Layout" onClick={() => runCommand("view.web")}>
        <Globe size={13} />
      </button>
      <button className="sb-item" onClick={() => runCommand("view.zoomOut")} aria-label="Zoom out">
        −
      </button>
      <input
        type="range"
        min={10}
        max={300}
        value={Math.round(zoom * 100)}
        aria-label="Zoom"
        onChange={(e) => setState({ zoom: Number(e.target.value) / 100 })}
      />
      <button className="sb-item" onClick={() => runCommand("view.zoomIn")} aria-label="Zoom in">
        +
      </button>
      <button className="sb-item" style={{ minWidth: 44 }} onClick={() => runCommand("view.zoom100")}>
        {Math.round(zoom * 100)}%
      </button>
    </footer>
  );
}

/* ---------------- Command palette ---------------- */

export function CommandPalette() {
  const open = useStore((s) => s.palette);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const list = useMemo(() => {
    const needle = q.toLowerCase().trim();
    const cmds = allCommands().filter((c) => !c.isEnabled || c.isEnabled());
    if (!needle) return cmds.slice(0, 60);
    const words = needle.split(/\s+/);
    return cmds
      .map((c) => {
        const hay = `${c.label} ${c.group} ${c.keywords ?? ""} ${(c.voice ?? []).join(" ")}`.toLowerCase();
        const ok = words.every((w) => hay.includes(w));
        const score = c.label.toLowerCase().startsWith(needle) ? 0 : c.label.toLowerCase().includes(needle) ? 1 : 2;
        return { c, ok, score };
      })
      .filter((x) => x.ok)
      .sort((a, b) => a.score - b.score)
      .map((x) => x.c);
  }, [q, open]);
  useEffect(() => {
    if (open) {
      setQ("");
      setSel(0);
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);
  if (!open) return null;
  const run = (id: string) => {
    setState({ palette: false });
    window.setTimeout(() => runCommand(id), 0);
  };
  return (
    <div className="modal-backdrop" style={{ alignItems: "flex-start", background: "rgba(0,0,0,0.25)" }} onMouseDown={() => setState({ palette: false })}>
      <div className="palette" role="dialog" aria-label="Command palette" onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={inputRef}
          placeholder="Type a command… (e.g. “table”, “landscape”, “dictate”)"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => Math.min(list.length - 1, s + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => Math.max(0, s - 1));
            } else if (e.key === "Enter" && list[sel]) run(list[sel].id);
            else if (e.key === "Escape") setState({ palette: false });
          }}
        />
        <div className="palette-list" role="listbox">
          {list.map((c, i) => {
            const Icon = c.icon;
            return (
              <div key={c.id} role="option" aria-selected={i === sel} className={`palette-item ${i === sel ? "sel" : ""}`} onMouseEnter={() => setSel(i)} onClick={() => run(c.id)}>
                {Icon ? <Icon size={15} /> : <span style={{ width: 15 }} />}
                <span>{c.label}</span>
                <span className="muted small">{c.group}</span>
                {c.shortcut ? <kbd className="shortcut">{formatShortcut(c.shortcut)}</kbd> : null}
              </div>
            );
          })}
          {list.length === 0 ? <div className="muted" style={{ padding: 12 }}>No matching commands</div> : null}
        </div>
      </div>
    </div>
  );
}

/* ---------------- Toast & dictation HUD ---------------- */

export function Toast() {
  const t = useStore((s) => s.toast);
  if (!t) return null;
  return (
    <div className="toast" role="status" aria-live="polite">
      {t.text}
    </div>
  );
}

export function DictationHud() {
  const d = useStore((s) => s.dictation);
  const mode = useStore((s) => s.dictationSettings.mode);
  if (d.status === "off") return null;
  const bars = [0.5, 0.8, 1, 0.8, 0.5, 0.7, 0.9];
  return (
    <div className="dictation-hud" role="status" aria-live="polite">
      <button
        className={`hud-mic ${d.status === "processing" ? "processing" : ""}`}
        title="Stop dictation (Ctrl+Shift+D)"
        onClick={() => runCommand("dictation.toggle")}
      >
        {d.status === "processing" || d.status === "starting" ? <Loader2 size={16} className="spin" /> : d.status === "error" ? <MicOff size={16} /> : <Mic size={16} />}
      </button>
      <div className={`hud-level ${d.speaking ? "speaking" : ""}`} aria-hidden="true" title="Microphone level">
        {bars.map((b, i) => (
          <span key={i} style={{ height: `${Math.max(3, Math.min(22, d.level * 22 * b + 3))}px` }} />
        ))}
      </div>
      <div className="hud-text">
        {d.status === "error"
          ? d.error
          : d.status === "starting"
            ? "Loading speech model…"
            : d.partial
              ? d.partial
              : d.speaking
                ? "Hearing you…"
                : d.status === "processing"
                  ? "Understanding what you said…"
                  : d.lastHeard
                    ? `Heard: “${d.lastHeard}”`
                    : "Listening… start talking"}
        {d.warning ? <span className="hud-warning">{d.warning}</span> : null}
        {d.device && d.status !== "error" ? <span className="hud-device">🎙 {d.device}</span> : null}
      </div>
      <span className="hud-mode">{mode}</span>
      <button className="btn" aria-label="Close" onClick={() => (getState().dictation.status === "error" ? setState((s) => ({ dictation: { ...s.dictation, status: "off" } })) : runCommand("dictation.toggle"))}>
        <X size={14} />
      </button>
    </div>
  );
}
