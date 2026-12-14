import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Popover, useAnchor } from "../components/Popover";
import { formatShortcut, getCommand, getEditor, runCommand } from "../commands/registry";
import { currentFontSizePt } from "../commands/definitions";

/** Re-render on every editor transaction so active states stay current. */
export function useEditorTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let raf = 0;
    const bump = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => setTick((t) => t + 1));
    };
    const attach = () => {
      const e = getEditor();
      if (!e) return false;
      e.on("transaction", bump);
      return true;
    };
    if (!attach()) {
      const id = window.setInterval(() => {
        if (attach()) window.clearInterval(id);
      }, 100);
      return () => window.clearInterval(id);
    }
    return () => {
      cancelAnimationFrame(raf);
      getEditor()?.off("transaction", bump);
    };
  }, []);
  return tick;
}

function tip(id: string, label?: string): string {
  const c = getCommand(id);
  const sc = formatShortcut(c?.shortcut);
  return `${label ?? c?.label ?? id}${sc ? ` (${sc})` : ""}`;
}

export function CmdButton(props: { cmd: string; size?: "large" | "small"; label?: string; showLabel?: boolean; args?: Record<string, unknown>; icon?: LucideIcon }) {
  const c = getCommand(props.cmd);
  if (!c) return null;
  const Icon = props.icon ?? c.icon;
  const isActive = c.isActive?.() ?? false;
  const enabled = c.isEnabled?.() ?? true;
  const large = props.size === "large";
  return (
    <button
      className={`btn ${large ? "rb-large" : "rb-small"} ${isActive ? "active" : ""}`}
      title={tip(props.cmd, props.label)}
      aria-label={props.label ?? c.label}
      aria-pressed={c.isActive ? isActive : undefined}
      disabled={!enabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => runCommand(props.cmd, props.args)}
    >
      {Icon ? <Icon size={large ? 24 : 16} strokeWidth={1.6} /> : null}
      {large || props.showLabel || !Icon ? <span className="lbl">{props.label ?? c.label}</span> : null}
    </button>
  );
}

export interface MenuItem {
  label: string;
  cmd?: string;
  args?: Record<string, unknown>;
  onClick?: () => void;
  checked?: boolean;
  separator?: boolean;
  shortcut?: string;
}

export function MenuButton(props: { icon?: LucideIcon; label: string; size?: "large" | "small"; items: MenuItem[] | (() => MenuItem[]); showLabel?: boolean; title?: string }) {
  const a = useAnchor<HTMLButtonElement>();
  const large = props.size === "large";
  const Icon = props.icon;
  const items = typeof props.items === "function" ? (a.open ? props.items() : []) : props.items;
  return (
    <>
      <button
        ref={a.ref}
        className={`btn ${large ? "rb-large" : "rb-small"} ${a.open ? "active" : ""}`}
        title={props.title ?? props.label}
        aria-haspopup="menu"
        aria-expanded={a.open}
        onMouseDown={(e) => e.preventDefault()}
        onClick={a.toggle}
      >
        {Icon ? <Icon size={large ? 24 : 16} strokeWidth={1.6} /> : null}
        {large || props.showLabel || !Icon ? (
          <span className="lbl">
            {props.label} <ChevronDown size={10} style={{ verticalAlign: "middle" }} />
          </span>
        ) : (
          <ChevronDown size={10} />
        )}
      </button>
      <Popover anchor={a.ref.current} open={a.open} onClose={a.close}>
        <div className="menu" role="menu">
          {items.map((it, i) =>
            it.separator ? (
              <div key={i} className="menu-sep" />
            ) : (
              <button
                key={i}
                role="menuitem"
                className="menu-item"
                onClick={() => {
                  a.close();
                  if (it.onClick) it.onClick();
                  else if (it.cmd) runCommand(it.cmd, it.args);
                }}
              >
                <span style={{ width: 14 }}>{it.checked ? "✓" : ""}</span>
                {it.label}
                {it.shortcut ? <span className="shortcut">{it.shortcut}</span> : null}
              </button>
            ),
          )}
        </div>
      </Popover>
    </>
  );
}

export const FONTS = [
  "Calibri",
  "Calibri Light",
  "Cambria",
  "Aptos",
  "Arial",
  "Arial Black",
  "Book Antiqua",
  "Calisto MT",
  "Candara",
  "Century Gothic",
  "Comic Sans MS",
  "Consolas",
  "Constantia",
  "Corbel",
  "Courier New",
  "Franklin Gothic Medium",
  "Garamond",
  "Georgia",
  "Helvetica",
  "Impact",
  "Lucida Console",
  "Palatino Linotype",
  "Segoe UI",
  "Tahoma",
  "Times New Roman",
  "Trebuchet MS",
  "Verdana",
  "Carlito",
  "Caladea",
  "Liberation Sans",
  "Liberation Serif",
  "DejaVu Sans",
  "DejaVu Serif",
  "Noto Sans",
  "Noto Serif",
  "Ubuntu",
  "SF Pro Text",
  "New York",
];

export function FontPicker() {
  const a = useAnchor<HTMLInputElement>();
  const e = getEditor();
  const current = (e?.getAttributes("textStyle").fontFamily as string | undefined)?.replace(/["']/g, "").split(",")[0] ?? "Calibri (Body)";
  const [val, setVal] = useState<string | null>(null);
  const apply = (name: string) => {
    setVal(null);
    a.close();
    if (name.trim()) runCommand("format.fontFamily", { name: name.trim() });
  };
  return (
    <>
      <input
        ref={a.ref}
        className="input"
        style={{ width: 150, height: 26 }}
        aria-label="Font"
        title="Font (Ctrl+Shift+F)"
        value={val ?? current}
        onFocus={(ev) => {
          setVal(current);
          a.setOpen(true);
          ev.currentTarget.select();
        }}
        onChange={(ev) => setVal(ev.target.value)}
        onKeyDown={(ev) => {
          if (ev.key === "Enter") apply(val ?? "");
          if (ev.key === "Escape") {
            setVal(null);
            a.close();
            getEditor()?.commands.focus();
          }
        }}
        onBlur={() => window.setTimeout(() => setVal(null), 150)}
      />
      <Popover anchor={a.ref.current} open={a.open} onClose={a.close}>
        <div className="menu" style={{ width: 230 }}>
          {FONTS.filter((f) => !val || val === current || f.toLowerCase().includes(val.toLowerCase())).map((f) => (
            <button key={f} className="menu-item" style={{ fontFamily: `"${f}"`, fontSize: 14 }} onClick={() => apply(f)}>
              {f}
            </button>
          ))}
        </div>
      </Popover>
    </>
  );
}

const SIZES = [8, 9, 10, 10.5, 11, 12, 14, 16, 18, 20, 22, 24, 26, 28, 36, 48, 72];

export function SizePicker() {
  const a = useAnchor<HTMLInputElement>();
  const cur = String(Math.round(currentFontSizePt() * 10) / 10);
  const [val, setVal] = useState<string | null>(null);
  const apply = (s: string) => {
    setVal(null);
    a.close();
    const n = parseFloat(s);
    if (n > 0 && n <= 1638) runCommand("format.fontSize", { size: n });
  };
  return (
    <>
      <input
        ref={a.ref}
        className="input"
        style={{ width: 52, height: 26 }}
        aria-label="Font size"
        title="Font Size (Ctrl+Shift+P)"
        value={val ?? cur}
        onFocus={(ev) => {
          setVal(cur);
          a.setOpen(true);
          ev.currentTarget.select();
        }}
        onChange={(ev) => setVal(ev.target.value)}
        onKeyDown={(ev) => {
          if (ev.key === "Enter") apply(val ?? cur);
          if (ev.key === "Escape") {
            setVal(null);
            a.close();
            getEditor()?.commands.focus();
          }
        }}
        onBlur={() => window.setTimeout(() => setVal(null), 150)}
      />
      <Popover anchor={a.ref.current} open={a.open} onClose={a.close}>
        <div className="menu" style={{ minWidth: 70 }}>
          {SIZES.map((s) => (
            <button key={s} className="menu-item" onClick={() => apply(String(s))}>
              {s}
            </button>
          ))}
        </div>
      </Popover>
    </>
  );
}

/** Word's theme palette: 10 base colors with tints/shades, plus standard colors. */
const THEME_BASE = ["#ffffff", "#000000", "#e7e6e6", "#44546a", "#4472c4", "#ed7d31", "#a5a5a5", "#ffc000", "#5b9bd5", "#70ad47"];
function mix(hex: string, t: number): string {
  const n = parseInt(hex.slice(1), 16);
  const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => Math.round(t >= 0 ? c + (255 - c) * t : c * (1 + t)));
  return `#${ch.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
}
const THEME_ROWS = [0, 0.8, 0.6, 0.4, -0.25, -0.5].map((t) => THEME_BASE.map((c) => (t === 0 ? c : mix(c, c === "#000000" && t > 0 ? t * 0.6 : t))));
const STANDARD = ["#c00000", "#ff0000", "#ffc000", "#ffff00", "#92d050", "#00b050", "#00b0f0", "#0070c0", "#002060", "#7030a0"];
const HIGHLIGHTS = ["#ffff00", "#00ff00", "#00ffff", "#ff00ff", "#0000ff", "#ff0000", "#000080", "#008080", "#008000", "#800080", "#800000", "#808000", "#808080", "#c0c0c0", "#000000"];

export function ColorButton(props: { cmd: "format.color" | "format.highlight"; icon: LucideIcon; label: string }) {
  const a = useAnchor<HTMLButtonElement>();
  const [last, setLast] = useState(props.cmd === "format.color" ? "#c00000" : "#ffff00");
  const Icon = props.icon;
  const pick = (color: string) => {
    a.close();
    if (color !== "none") setLast(color);
    runCommand(props.cmd, { color });
  };
  return (
    <span className="dropdown">
      <button className="btn rb-small color-btn" title={props.label} onMouseDown={(e) => e.preventDefault()} onClick={() => runCommand(props.cmd, { color: last })}>
        <Icon size={15} strokeWidth={1.6} />
        <span className="swatch" style={{ background: last }} />
      </button>
      <button ref={a.ref} className="btn dropdown-caret" aria-label={`${props.label} options`} onMouseDown={(e) => e.preventDefault()} onClick={a.toggle}>
        <ChevronDown size={10} />
      </button>
      <Popover anchor={a.ref.current} open={a.open} onClose={a.close}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {props.cmd === "format.color" ? (
            <>
              <div className="small muted">Theme Colors</div>
              <div className="palette-colors">
                {THEME_ROWS.flat().map((c, i) => (
                  <button key={i} style={{ background: c }} title={c} onClick={() => pick(c)} />
                ))}
              </div>
              <div className="small muted">Standard Colors</div>
              <div className="palette-colors">
                {STANDARD.map((c) => (
                  <button key={c} style={{ background: c }} title={c} onClick={() => pick(c)} />
                ))}
              </div>
            </>
          ) : (
            <div className="palette-colors" style={{ gridTemplateColumns: "repeat(5, 22px)" }}>
              {HIGHLIGHTS.map((c) => (
                <button key={c} style={{ background: c, width: 22, height: 22 }} title={c} onClick={() => pick(c)} />
              ))}
            </div>
          )}
          <div className="row">
            <button className="menu-item" onClick={() => pick("none")}>
              {props.cmd === "format.color" ? "Automatic" : "No Color"}
            </button>
            <label className="menu-item">
              More Colors…
              <input type="color" style={{ width: 28, height: 20, border: 0, background: "none" }} onChange={(e) => pick(e.target.value)} />
            </label>
          </div>
        </div>
      </Popover>
    </span>
  );
}

const STYLES: { id: string; label: string; cmd: string; args?: Record<string, unknown>; sample: ReactNode }[] = [
  { id: "normal", label: "Normal", cmd: "para.normal", sample: <span style={{ fontSize: 13 }}>AaBbCc</span> },
  { id: "title", label: "Title", cmd: "para.title", sample: <span style={{ fontSize: 20 }}>AaBb</span> },
  { id: "subtitle", label: "Subtitle", cmd: "para.subtitle", sample: <span style={{ fontSize: 13, letterSpacing: 1 }}>AaBbCc</span> },
  { id: "h1", label: "Heading 1", cmd: "para.h1", sample: <span style={{ fontSize: 16, color: "#7aa2ff" }}>AaBbC</span> },
  { id: "h2", label: "Heading 2", cmd: "para.h2", sample: <span style={{ fontSize: 14, color: "#7aa2ff" }}>AaBbCc</span> },
  { id: "h3", label: "Heading 3", cmd: "para.h3", sample: <span style={{ fontSize: 13, color: "#9db4ff" }}>AaBbCc</span> },
  { id: "quote", label: "Quote", cmd: "para.quote", sample: <i style={{ fontSize: 13 }}>AaBbCc</i> },
  { id: "code", label: "Code", cmd: "para.codeBlock", sample: <code style={{ fontSize: 12 }}>AaBbCc</code> },
];

export function StyleGallery() {
  return (
    <div className="style-gallery" role="listbox" aria-label="Styles">
      {STYLES.map((s) => {
        const active = getCommand(s.cmd)?.isActive?.() ?? false;
        return (
          <button
            key={s.id}
            role="option"
            aria-selected={active}
            className={`style-chip ${active ? "active" : ""}`}
            title={tip(s.cmd, s.label)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => runCommand(s.cmd, s.args)}
          >
            <span className="sample">{s.sample}</span>
            <span>{s.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function TableGridButton() {
  const a = useAnchor<HTMLButtonElement>();
  const [hover, setHover] = useState({ r: 0, c: 0 });
  const getIcon = getCommand("insert.table")?.icon;
  const Icon = getIcon!;
  return (
    <>
      <button ref={a.ref} className={`btn rb-large ${a.open ? "active" : ""}`} title="Insert Table" onMouseDown={(e) => e.preventDefault()} onClick={a.toggle}>
        <Icon size={24} strokeWidth={1.6} />
        <span className="lbl">
          Table <ChevronDown size={10} style={{ verticalAlign: "middle" }} />
        </span>
      </button>
      <Popover anchor={a.ref.current} open={a.open} onClose={a.close}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="small">{hover.r ? `${hover.c} × ${hover.r} Table` : "Insert Table"}</div>
          <div className="table-grid" onMouseLeave={() => setHover({ r: 0, c: 0 })}>
            {Array.from({ length: 8 }, (_, r) =>
              Array.from({ length: 10 }, (_, c) => (
                <div
                  key={`${r}-${c}`}
                  className={r < hover.r && c < hover.c ? "on" : ""}
                  onMouseEnter={() => setHover({ r: r + 1, c: c + 1 })}
                  onClick={() => {
                    a.close();
                    runCommand("insert.table", { rows: r + 1, cols: c + 1 });
                  }}
                />
              )),
            )}
          </div>
          <div className="menu-sep" />
          <button
            className="menu-item"
            onClick={() => {
              a.close();
              runCommand("insert.table");
            }}
          >
            Insert Table…
          </button>
        </div>
      </Popover>
    </>
  );
}
