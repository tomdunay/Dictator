import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import { X, ChevronUp, ChevronDown, Download, Trash2, Cpu, KeyRound, CheckCircle2 } from "lucide-react";
import { allCommands, formatShortcut } from "../commands/registry";
import { searchKey } from "../editor/extensions/SearchReplace";
import { FONTS } from "../ribbon/controls";
import { PAPER_SIZES, getState, setDictationSettings, setState, toast, useStore } from "../state/store";
import type { AsrModelId, NluModelId, PageSetup, PaperSizeId, Theme, PageMode } from "../state/store";
import { isTauri } from "../files/io";
import { processUtterance } from "../dictation/controller";
import type { Action } from "../dictation/actions";

function Modal(props: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; floating?: boolean; width?: number }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [props.onClose]);
  const body = (
    <div className={`modal ${props.floating ? "floating" : ""}`} role="dialog" aria-modal={!props.floating} aria-label={props.title} style={{ width: props.width }} onMouseDown={(e) => e.stopPropagation()}>
      <div className="modal-title">
        {props.title}
        <button className="btn" aria-label="Close" onClick={props.onClose}>
          <X size={15} />
        </button>
      </div>
      <div className="modal-body">{props.children}</div>
      {props.footer ? <div className="modal-footer">{props.footer}</div> : null}
    </div>
  );
  if (props.floating) return body;
  return (
    <div className="modal-backdrop" onMouseDown={props.onClose}>
      {body}
    </div>
  );
}

const close = () => {
  setState({ dialog: null });
};

/* ---------------- Find & Replace ---------------- */

function FindReplace({ editor }: { editor: Editor }) {
  const initial = useStore((s) => s.findQuery);
  const [q, setQ] = useState(initial || editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to).slice(0, 100));
  const [rep, setRep] = useState("");
  const [opts, setOpts] = useState({ caseSensitive: false, wholeWord: false, regex: false });
  const [, setTick] = useState(0);
  useEffect(() => {
    editor.commands.setSearch({ query: q, ...opts });
  }, [q, opts, editor]);
  useEffect(() => {
    const t = () => setTick((x) => x + 1);
    editor.on("transaction", t);
    return () => {
      editor.off("transaction", t);
      editor.commands.clearSearch();
    };
  }, [editor]);
  const st = searchKey.getState(editor.state);
  const status = !q ? "" : st?.error ? `Invalid pattern: ${st.error}` : st && st.results.length ? `${st.current + 1} of ${st.results.length}` : "No results";
  return (
    <Modal title="Find and Replace" onClose={close} floating width={420}>
      <label className="field">
        Find what
        <div className="row">
          <input
            className="input"
            style={{ flex: 1 }}
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") editor.commands[e.shiftKey ? "findPrevious" : "findNext"]();
            }}
          />
          <button className="btn" aria-label="Previous" onClick={() => editor.commands.findPrevious()}>
            <ChevronUp size={15} />
          </button>
          <button className="btn" aria-label="Next" onClick={() => editor.commands.findNext()}>
            <ChevronDown size={15} />
          </button>
        </div>
      </label>
      <div className="small muted">{status}</div>
      <label className="field">
        Replace with
        <input className="input" value={rep} onChange={(e) => setRep(e.target.value)} />
      </label>
      <div className="row">
        <label className="check">
          <input type="checkbox" checked={opts.caseSensitive} onChange={(e) => setOpts({ ...opts, caseSensitive: e.target.checked })} /> Match case
        </label>
        <label className="check">
          <input type="checkbox" checked={opts.wholeWord} onChange={(e) => setOpts({ ...opts, wholeWord: e.target.checked })} /> Whole words
        </label>
        <label className="check" title="Regular expressions; use $1 in the replacement">
          <input type="checkbox" checked={opts.regex} onChange={(e) => setOpts({ ...opts, regex: e.target.checked })} /> Regex
        </label>
      </div>
      <div className="small muted">Special: ^t = tab.</div>
      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button className="btn secondary" onClick={() => editor.commands.findNext()}>
          Find Next
        </button>
        <button className="btn secondary" onClick={() => editor.commands.replaceCurrent(rep) && editor.commands.findNext()}>
          Replace
        </button>
        <button
          className="btn primary"
          onClick={() => {
            const n = st?.results.length ?? 0;
            if (editor.commands.replaceAll(rep)) toast(`Replaced ${n} occurrence(s).`);
          }}
        >
          Replace All
        </button>
      </div>
    </Modal>
  );
}

/* ---------------- Font ---------------- */

function FontDialog({ editor }: { editor: Editor }) {
  const ts = editor.getAttributes("textStyle");
  const [family, setFamily] = useState<string>((ts.fontFamily as string) ?? "Calibri");
  const [size, setSize] = useState<string>(ts.fontSize ? String(parseFloat(ts.fontSize as string)) : "11");
  const [color, setColor] = useState<string>((ts.color as string) ?? "#000000");
  const [fx, setFx] = useState({
    bold: editor.isActive("bold"),
    italic: editor.isActive("italic"),
    underline: editor.isActive("underline"),
    strike: editor.isActive("strike"),
    subscript: editor.isActive("subscript"),
    superscript: editor.isActive("superscript"),
  });
  const apply = () => {
    const c = editor.chain().focus().setFontFamily(family).setFontSize(`${parseFloat(size) || 11}pt`).setColor(color);
    (["bold", "italic", "underline", "strike", "subscript", "superscript"] as const).forEach((k) => {
      if (fx[k] !== editor.isActive(k)) c.toggleMark(k);
    });
    c.run();
    close();
  };
  return (
    <Modal
      title="Font"
      onClose={close}
      footer={
        <>
          <button className="btn secondary" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" onClick={apply}>
            OK
          </button>
        </>
      }
    >
      <div className="grid2">
        <label className="field">
          Font
          <select className="select" value={family} onChange={(e) => setFamily(e.target.value)}>
            {[family, ...FONTS.filter((f) => f !== family)].map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          Size (pt)
          <input className="input" type="number" min={1} max={1638} step={0.5} value={size} onChange={(e) => setSize(e.target.value)} />
        </label>
      </div>
      <label className="field">
        Font color
        <input type="color" value={color.startsWith("#") ? color.slice(0, 7) : "#000000"} onChange={(e) => setColor(e.target.value)} />
      </label>
      <div className="grid2">
        {(Object.keys(fx) as (keyof typeof fx)[]).map((k) => (
          <label key={k} className="check">
            <input type="checkbox" checked={fx[k]} onChange={(e) => setFx({ ...fx, [k]: e.target.checked })} />
            {k[0].toUpperCase() + k.slice(1)}
          </label>
        ))}
      </div>
      <div className="preview-box" style={{ fontFamily: family, fontSize: `${size}pt`, color, fontWeight: fx.bold ? 700 : 400, fontStyle: fx.italic ? "italic" : "normal", textDecoration: `${fx.underline ? "underline" : ""} ${fx.strike ? "line-through" : ""}` }}>
        The quick brown fox jumps over the lazy dog
      </div>
    </Modal>
  );
}

/* ---------------- Paragraph ---------------- */

function ParagraphDialog({ editor }: { editor: Editor }) {
  const a = editor.isActive("heading") ? editor.getAttributes("heading") : editor.getAttributes("paragraph");
  const [v, setV] = useState({
    textAlign: (a.textAlign as string) ?? "left",
    indentLeft: String(a.indentLeft ?? 0),
    indentRight: String(a.indentRight ?? 0),
    special: (a.indentFirst ?? 0) > 0 ? "first" : (a.indentFirst ?? 0) < 0 ? "hanging" : "none",
    by: String(Math.abs(a.indentFirst ?? 0) || 36),
    spaceBefore: String(a.spaceBefore ?? 0),
    spaceAfter: String(a.spaceAfter ?? 8),
    lineHeight: String(a.lineHeight ?? 1.15),
    keepWithNext: !!a.keepWithNext,
    pageBreakBefore: !!a.pageBreakBefore,
  });
  const apply = () => {
    const by = parseFloat(v.by) || 0;
    editor
      .chain()
      .focus()
      .setTextAlign(v.textAlign)
      .setParagraphFormat({
        indentLeft: parseFloat(v.indentLeft) || null,
        indentRight: parseFloat(v.indentRight) || null,
        indentFirst: v.special === "first" ? by : v.special === "hanging" ? -by : null,
        spaceBefore: parseFloat(v.spaceBefore) || 0,
        spaceAfter: parseFloat(v.spaceAfter) || 0,
        lineHeight: parseFloat(v.lineHeight) || null,
        keepWithNext: v.keepWithNext || null,
        pageBreakBefore: v.pageBreakBefore || null,
      })
      .run();
    close();
  };
  const num = (k: keyof typeof v, label: string, step = 1) => (
    <label className="field">
      {label}
      <input className="input" type="number" step={step} value={v[k] as string} onChange={(e) => setV({ ...v, [k]: e.target.value })} />
    </label>
  );
  return (
    <Modal
      title="Paragraph"
      onClose={close}
      footer={
        <>
          <button className="btn secondary" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" onClick={apply}>
            OK
          </button>
        </>
      }
    >
      <label className="field">
        Alignment
        <select className="select" value={v.textAlign} onChange={(e) => setV({ ...v, textAlign: e.target.value })}>
          <option value="left">Left</option>
          <option value="center">Centered</option>
          <option value="right">Right</option>
          <option value="justify">Justified</option>
        </select>
      </label>
      <div className="small muted">Indentation (points; 72 pt = 1 inch)</div>
      <div className="grid2">
        {num("indentLeft", "Left", 6)}
        {num("indentRight", "Right", 6)}
        <label className="field">
          Special
          <select className="select" value={v.special} onChange={(e) => setV({ ...v, special: e.target.value })}>
            <option value="none">(none)</option>
            <option value="first">First line</option>
            <option value="hanging">Hanging</option>
          </select>
        </label>
        {num("by", "By", 6)}
      </div>
      <div className="small muted">Spacing</div>
      <div className="grid2">
        {num("spaceBefore", "Before (pt)", 6)}
        {num("spaceAfter", "After (pt)", 6)}
        {num("lineHeight", "Line spacing (multiple)", 0.05)}
      </div>
      <label className="check">
        <input type="checkbox" checked={v.keepWithNext} onChange={(e) => setV({ ...v, keepWithNext: e.target.checked })} /> Keep with next
      </label>
      <label className="check">
        <input type="checkbox" checked={v.pageBreakBefore} onChange={(e) => setV({ ...v, pageBreakBefore: e.target.checked })} /> Page break before
      </label>
    </Modal>
  );
}

/* ---------------- Page setup ---------------- */

function PageSetupDialog() {
  const initialTab = useStore((s) => s.optionsTab);
  const [ps, setPs] = useState<PageSetup>(getState().pageSetup);
  const [tab, setTab] = useState(initialTab === "headerFooter" ? "hf" : "margins");
  const apply = () => {
    setState({ pageSetup: ps, dialog: null, dirty: true, optionsTab: "general" });
  };
  const m = (k: keyof PageSetup["margins"], label: string) => (
    <label className="field">
      {label} (in)
      <input className="input" type="number" min={0} max={10} step={0.05} value={ps.margins[k]} onChange={(e) => setPs({ ...ps, margins: { ...ps.margins, [k]: Math.max(0, parseFloat(e.target.value) || 0) } })} />
    </label>
  );
  return (
    <Modal
      title="Page Setup"
      onClose={close}
      width={480}
      footer={
        <>
          <button className="btn secondary" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" onClick={apply}>
            OK
          </button>
        </>
      }
    >
      <div className="tabs">
        {[
          ["margins", "Margins"],
          ["paper", "Paper"],
          ["hf", "Header & Footer"],
        ].map(([id, label]) => (
          <button key={id} className={tab === id ? "active" : ""} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {tab === "margins" ? (
        <>
          <div className="grid2">
            {m("top", "Top")}
            {m("bottom", "Bottom")}
            {m("left", "Left")}
            {m("right", "Right")}
          </div>
          <label className="field">
            Orientation
            <select className="select" value={ps.orientation} onChange={(e) => setPs({ ...ps, orientation: e.target.value as "portrait" })}>
              <option value="portrait">Portrait</option>
              <option value="landscape">Landscape</option>
            </select>
          </label>
        </>
      ) : tab === "paper" ? (
        <label className="field">
          Paper size
          <select className="select" value={ps.size} onChange={(e) => setPs({ ...ps, size: e.target.value as PaperSizeId })}>
            {(Object.keys(PAPER_SIZES) as PaperSizeId[]).map((k) => (
              <option key={k} value={k}>
                {PAPER_SIZES[k].label}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <>
          <label className="field">
            Header
            <input className="input" value={ps.header} placeholder="e.g. {TITLE}" onChange={(e) => setPs({ ...ps, header: e.target.value })} />
          </label>
          <label className="field">
            Footer
            <input className="input" value={ps.footer} placeholder="e.g. Page {PAGE} of {PAGES}" onChange={(e) => setPs({ ...ps, footer: e.target.value })} />
          </label>
          <div className="small muted">
            Fields: <code>{"{PAGE}"}</code> page number, <code>{"{PAGES}"}</code> total pages, <code>{"{TITLE}"}</code> document name, <code>{"{DATE}"}</code> today.
          </div>
          <div className="row">
            {["Page {PAGE}", "Page {PAGE} of {PAGES}", "{PAGE}", "{TITLE} · {DATE}"].map((t) => (
              <button key={t} className="btn secondary small" onClick={() => setPs({ ...ps, footer: t })}>
                {t}
              </button>
            ))}
          </div>
          <label className="check">
            <input type="checkbox" checked={ps.differentFirstPage} onChange={(e) => setPs({ ...ps, differentFirstPage: e.target.checked })} /> Different first page
          </label>
        </>
      )}
    </Modal>
  );
}

/* ---------------- Insert table / link / symbol ---------------- */

function InsertTableDialog({ editor }: { editor: Editor }) {
  const [rows, setRows] = useState(3);
  const [cols, setCols] = useState(3);
  const [header, setHeader] = useState(true);
  return (
    <Modal
      title="Insert Table"
      onClose={close}
      footer={
        <>
          <button className="btn secondary" onClick={close}>
            Cancel
          </button>
          <button
            className="btn primary"
            onClick={() => {
              editor.chain().focus().insertTable({ rows, cols, withHeaderRow: header }).run();
              close();
            }}
          >
            OK
          </button>
        </>
      }
    >
      <div className="grid2">
        <label className="field">
          Number of columns
          <input className="input" type="number" min={1} max={63} value={cols} onChange={(e) => setCols(Math.max(1, Math.min(63, +e.target.value || 1)))} />
        </label>
        <label className="field">
          Number of rows
          <input className="input" type="number" min={1} max={500} value={rows} onChange={(e) => setRows(Math.max(1, Math.min(500, +e.target.value || 1)))} />
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={header} onChange={(e) => setHeader(e.target.checked)} /> Header row
      </label>
    </Modal>
  );
}

function LinkDialog({ editor }: { editor: Editor }) {
  const existing = editor.getAttributes("link").href as string | undefined;
  const sel = editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to);
  const [href, setHref] = useState(existing ?? (/^https?:\/\//.test(sel) ? sel : ""));
  const [text, setText] = useState(sel);
  const apply = () => {
    const url = href.trim();
    if (!url) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
      return close();
    }
    const safe = /^(https?:|mailto:|#)/i.test(url) ? url : `https://${url}`;
    if (editor.state.selection.empty && text) {
      editor.chain().focus().insertContent({ type: "text", text, marks: [{ type: "link", attrs: { href: safe } }] }).run();
    } else editor.chain().focus().extendMarkRange("link").setLink({ href: safe }).run();
    close();
  };
  return (
    <Modal
      title="Insert Hyperlink"
      onClose={close}
      footer={
        <>
          {existing ? (
            <button
              className="btn danger"
              onClick={() => {
                editor.chain().focus().extendMarkRange("link").unsetLink().run();
                close();
              }}
            >
              Remove Link
            </button>
          ) : null}
          <button className="btn secondary" onClick={close}>
            Cancel
          </button>
          <button className="btn primary" onClick={apply}>
            OK
          </button>
        </>
      }
    >
      <label className="field">
        Text to display
        <input className="input" value={text} onChange={(e) => setText(e.target.value)} disabled={!editor.state.selection.empty} />
      </label>
      <label className="field">
        Address
        <input className="input" autoFocus value={href} placeholder="https://" onChange={(e) => setHref(e.target.value)} onKeyDown={(e) => e.key === "Enter" && apply()} />
      </label>
    </Modal>
  );
}

const SYMBOL_SETS: Record<string, string> = {
  Common: "©®™§¶†‡•…–—‘’“”«»‹›¡¿°±×÷≈≠≤≥∞√∑∏∫∂µπΩ€£¥¢₹₽₩฿¤½⅓⅔¼¾⅛⅜⅝⅞¹²³⁴ⁿ‰′″",
  Arrows: "←↑→↓↔↕↖↗↘↙⇐⇑⇒⇓⇔⇕➔➜➤↩↪↺↻⟵⟶⟷",
  Math: "∀∁∂∃∄∅∆∇∈∉∋∌∏∐∑−∓∗∘∙√∛∜∝∞∟∠∡∢∣∤∥∦∧∨∩∪∫∬∭∮∴∵∶∷≅≈≡≢≤≥≪≫⊂⊃⊄⊅⊆⊇⊕⊗⊥⋅",
  Greek: "ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩαβγδεζηθικλμνξοπρστυφχψω",
  Shapes: "■□▪▫▬▲△▶▷▼▽◀◁◆◇○●◎◐◑★☆✓✔✗✘☐☑☒♠♣♥♦♪♫☀☁☂☃☎☺☹⚑⚐",
  Latin: "ÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞßàáâãäåæçèéêëìíîïðñòóôõöøùúûüýþÿŒœŠšŸŽž",
};

function SymbolDialog({ editor }: { editor: Editor }) {
  const [set, setSet] = useState("Common");
  const [recent, setRecent] = useState<string[]>(() => JSON.parse(localStorage.getItem("dictator.recentSymbols") ?? "[]") as string[]);
  const insert = (ch: string) => {
    editor.view.dispatch(editor.state.tr.insertText(ch));
    const r = [ch, ...recent.filter((x) => x !== ch)].slice(0, 16);
    setRecent(r);
    localStorage.setItem("dictator.recentSymbols", JSON.stringify(r));
  };
  return (
    <Modal title="Symbol" onClose={close} width={560}>
      <div className="tabs">
        {Object.keys(SYMBOL_SETS).map((k) => (
          <button key={k} className={set === k ? "active" : ""} onClick={() => setSet(k)}>
            {k}
          </button>
        ))}
      </div>
      <div className="symbol-grid">
        {[...SYMBOL_SETS[set]].map((ch, i) => (
          <button key={i} title={`U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`} onClick={() => insert(ch)}>
            {ch}
          </button>
        ))}
      </div>
      {recent.length ? (
        <>
          <div className="small muted">Recently used</div>
          <div className="symbol-grid">
            {recent.map((ch, i) => (
              <button key={i} onClick={() => insert(ch)}>
                {ch}
              </button>
            ))}
          </div>
        </>
      ) : null}
    </Modal>
  );
}

/* ---------------- Word count ---------------- */

function WordCountDialog({ editor }: { editor: Editor }) {
  const stats = useMemo(() => {
    const { from, to, empty } = editor.state.selection;
    const text = empty ? editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n", " ") : editor.state.doc.textBetween(from, to, "\n", " ");
    const words = (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu) ?? []).length;
    const chars = text.replace(/\n/g, "").length;
    const charsNoSpace = text.replace(/\s/g, "").length;
    let paragraphs = 0;
    editor.state.doc.descendants((n) => {
      if (n.isTextblock && n.textContent.trim()) paragraphs++;
    });
    const sentences = (text.match(/[^.!?…]+[.!?…]+/g) ?? []).length || (words ? 1 : 0);
    const syllables = (text.toLowerCase().match(/[aeiouy]+/g) ?? []).length;
    const fk = words && sentences ? 206.835 - 1.015 * (words / sentences) - 84.6 * (syllables / words) : 0;
    const grade = words && sentences ? 0.39 * (words / sentences) + 11.8 * (syllables / words) - 15.59 : 0;
    return { words, chars, charsNoSpace, paragraphs, sentences, pages: getState().pageInfo.total, fk, grade, selection: !empty, minutes: Math.max(1, Math.round(words / 230)) };
  }, [editor]);
  return (
    <Modal title={stats.selection ? "Word Count (selection)" : "Word Count"} onClose={close} footer={<button className="btn primary" onClick={close}>Close</button>}>
      <div className="kv">
        <span>Pages</span>
        <b>{stats.pages}</b>
        <span>Words</span>
        <b>{stats.words.toLocaleString()}</b>
        <span>Characters (no spaces)</span>
        <b>{stats.charsNoSpace.toLocaleString()}</b>
        <span>Characters (with spaces)</span>
        <b>{stats.chars.toLocaleString()}</b>
        <span>Paragraphs</span>
        <b>{stats.paragraphs}</b>
        <span>Sentences</span>
        <b>{stats.sentences}</b>
        <span>Reading time</span>
        <b>~{stats.minutes} min</b>
        <span>Flesch Reading Ease</span>
        <b>{stats.fk.toFixed(1)}</b>
        <span>Flesch–Kincaid Grade Level</span>
        <b>{Math.max(0, stats.grade).toFixed(1)}</b>
      </div>
    </Modal>
  );
}

/* ---------------- Options (incl. dictation models) ---------------- */

interface ModelInfo {
  id: string;
  kind: "asr" | "nlu";
  label: string;
  size_mb: number;
  downloaded: boolean;
  recommended: boolean;
  description: string;
}
interface HardwareInfo {
  cpu: string;
  cores: number;
  ram_gb: number;
  gpu: string;
  tier: string;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

function DictationSettingsPanel() {
  const ds = useStore((s) => s.dictationSettings);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [hw, setHw] = useState<HardwareInfo | null>(null);
  const [devices, setDevices] = useState<string[]>([]);
  const [progress, setProgress] = useState<Record<string, number>>({});
  const [hasKey, setHasKey] = useState(false);
  const [keyInput, setKeyInput] = useState("");
  const tauri = isTauri();

  const refresh = async () => {
    if (!tauri) return;
    try {
      const list = await tauriInvoke<ModelInfo[]>("models_list");
      setModels(list);
      // If the selected model isn't downloaded but another one is, select the downloaded one.
      const cur = getState().dictationSettings;
      const have = (kind: "asr" | "nlu") => list.filter((m) => m.kind === kind && m.downloaded);
      const asr = have("asr");
      if (asr.length && !asr.some((m) => m.id === cur.asrModel)) setDictationSettings({ asrModel: asr[0].id as AsrModelId });
      const nlu = have("nlu");
      if (cur.nluModel !== "none" && nlu.length && !nlu.some((m) => m.id === cur.nluModel)) setDictationSettings({ nluModel: nlu[0].id as NluModelId });
      setHw(await tauriInvoke<HardwareInfo>("hardware_info"));
      setDevices(await tauriInvoke<string[]>("audio_devices"));
      setHasKey(await tauriInvoke<boolean>("cloud_key_status"));
    } catch (e) {
      console.warn(e);
    }
  };
  useEffect(() => {
    void refresh();
    if (!tauri) return;
    let un: (() => void) | undefined;
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      un = await listen<{ id: string; received: number; total: number; done: boolean; error: string | null }>("models://progress", (e) => {
        const p = e.payload;
        if (p.error) {
          toast(`Download failed: ${p.error}`);
          setProgress((x) => ({ ...x, [p.id]: -1 }));
        } else if (p.done) {
          setProgress((x) => {
            const n = { ...x };
            delete n[p.id];
            return n;
          });
          toast("Model downloaded and verified.");
          void refresh();
        } else setProgress((x) => ({ ...x, [p.id]: p.total ? p.received / p.total : 0 }));
      });
    });
    return () => un?.();
  }, []);

  const modelRow = (m: ModelInfo) => {
    const selected = m.kind === "asr" ? ds.asrModel === m.id : ds.nluModel === m.id;
    const p = progress[m.id];
    return (
      <div key={m.id} className="comment-card" style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <input
          type="radio"
          name={m.kind}
          checked={selected}
          disabled={!m.downloaded}
          onChange={() => setDictationSettings(m.kind === "asr" ? { asrModel: m.id as AsrModelId } : { nluModel: m.id as NluModelId })}
          aria-label={`Use ${m.label}`}
        />
        <div style={{ flex: 1 }}>
          <div>
            <b>{m.label}</b> {m.recommended ? <span className="small" style={{ color: "var(--success)" }}>· recommended for this PC</span> : null}
          </div>
          <div className="small muted">
            {m.description} · {m.size_mb >= 1000 ? `${(m.size_mb / 1000).toFixed(1)} GB` : `${m.size_mb} MB`}
          </div>
          {p != null && p >= 0 ? (
            <div style={{ height: 4, background: "var(--bg-active)", borderRadius: 2, marginTop: 4 }}>
              <div style={{ width: `${Math.round(p * 100)}%`, height: 4, background: "var(--accent)", borderRadius: 2 }} />
            </div>
          ) : null}
        </div>
        {m.downloaded ? (
          <>
            <CheckCircle2 size={16} color="var(--success)" aria-label="Downloaded" />
            <button className="btn" title="Delete model" onClick={() => tauriInvoke("model_delete", { id: m.id }).then(refresh)}>
              <Trash2 size={14} />
            </button>
          </>
        ) : (
          <button
            className="btn secondary"
            disabled={p != null && p >= 0}
            onClick={() => {
              setProgress((x) => ({ ...x, [m.id]: 0 }));
              tauriInvoke("model_download", { id: m.id }).catch((e) => toast(String(e)));
            }}
          >
            <Download size={14} /> {p != null && p >= 0 ? `${Math.round(p * 100)}%` : "Download"}
          </button>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="grid2">
        <label className="field">
          Mode
          <select className="select" value={ds.mode} onChange={(e) => setDictationSettings({ mode: e.target.value as "smart" })}>
            <option value="smart">Smart: understands you (removes “um”, applies corrections, commands)</option>
            <option value="verbatim">Verbatim: exact words</option>
            <option value="command">Commands only</option>
          </select>
        </label>
        <label className="field">
          Language
          <select className="select" value={ds.language} onChange={(e) => setDictationSettings({ language: e.target.value })}>
            {[
              ["en", "English"],
              ["auto", "Detect automatically"],
              ["es", "Spanish"],
              ["fr", "French"],
              ["de", "German"],
              ["it", "Italian"],
              ["pt", "Portuguese"],
              ["nl", "Dutch"],
              ["pl", "Polish"],
              ["ja", "Japanese"],
              ["zh", "Chinese"],
            ].map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={ds.removeFillers} onChange={(e) => setDictationSettings({ removeFillers: e.target.checked })} /> Remove filler words (um, uh)
      </label>
      <label className="check">
        <input type="checkbox" checked={ds.confirmDestructive} onChange={(e) => setDictationSettings({ confirmDestructive: e.target.checked })} /> Ask before voice commands that delete or replace a lot
      </label>
      <label className="field">
        <span>Custom words</span>
        <textarea
          rows={3}
          value={ds.vocabulary ?? ""}
          placeholder="Names, places and jargon you use, separated by commas, e.g. Siobhan, Okonkwo, Kubernetes, Tallinn"
          onChange={(e) => setDictationSettings({ vocabulary: e.target.value })}
        />
        <span className="small muted">
          Dictation spells these correctly. It also learns names already used in your document.
        </span>
      </label>
      {!tauri ? (
        <div className="comment-card small">
          You're running the browser preview. Local speech and language models run in the desktop app (Windows, macOS, Linux). Here, dictation uses the browser's speech service if available, and the Test Console runs the rules engine.
        </div>
      ) : (
        <>
          {hw ? (
            <div className="small muted">
              <Cpu size={12} style={{ verticalAlign: "middle" }} /> {hw.cpu} · {hw.cores} cores · {hw.ram_gb.toFixed(0)} GB RAM · {hw.gpu} · suggested tier: <b>{hw.tier}</b>
            </div>
          ) : null}
          <label className="field">
            Microphone
            <select className="select" value={ds.inputDevice ?? ""} onChange={(e) => setDictationSettings({ inputDevice: e.target.value || null })}>
              <option value="">System default</option>
              {devices.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </label>
          <div className="small muted">Speech recognition models (run on this computer)</div>
          <div className="small muted" style={{ marginBottom: 6 }}>
            Your words appear instantly from the smallest model you have downloaded (Whisper Base is ideal). The model you select below then re-reads
            each sentence and corrects it a moment later. On most laptops, select <b>Whisper Small (English, compact)</b> and keep Whisper Base
            downloaded too: corrections arrive in under 2 seconds. <b>Whisper Large v3 Turbo</b> is slightly more accurate but needs a graphics card (GPU)
            to keep up.
          </div>
          {models.filter((m) => m.kind === "asr").map(modelRow)}
          <div className="small muted">Understanding models (run on this computer)</div>
          <div className="comment-card" style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <input type="radio" name="nlu" checked={ds.nluModel === "none"} onChange={() => setDictationSettings({ nluModel: "none" })} aria-label="Rules only" />
            <div>
              <b>Rules only</b>
              <div className="small muted">Instant and tiny. Handles punctuation, fillers, simple corrections and commands.</div>
            </div>
          </div>
          {models.filter((m) => m.kind === "nlu").map(modelRow)}
        </>
      )}
      <div className="small muted">Cloud mode (optional)</div>
      <div className="comment-card">
        <label className="check">
          <input type="checkbox" checked={ds.cloudEnabled} disabled={!tauri} onChange={(e) => setDictationSettings({ cloudEnabled: e.target.checked })} />
          Use Claude for the best understanding and rewriting. Sends text only (never audio) to Anthropic: the transcript, nearby document text, and text you choose to rewrite.
        </label>
        <div className="row" style={{ marginTop: 8 }}>
          <label className="field" style={{ flex: 1 }}>
            Model
            <input className="input" value={ds.cloudModel} onChange={(e) => setDictationSettings({ cloudModel: e.target.value })} />
          </label>
        </div>
        {tauri ? (
          <div className="row" style={{ marginTop: 8 }}>
            <KeyRound size={14} />
            {hasKey ? (
              <>
                <span className="small">API key saved in the system keychain.</span>
                <button className="btn secondary small" onClick={() => tauriInvoke("cloud_key_set", { key: null }).then(refresh)}>
                  Remove
                </button>
              </>
            ) : (
              <>
                <input className="input" type="password" style={{ flex: 1 }} placeholder="Anthropic API key" value={keyInput} onChange={(e) => setKeyInput(e.target.value)} autoComplete="off" />
                <button
                  className="btn secondary small"
                  disabled={!keyInput.trim()}
                  onClick={() =>
                    tauriInvoke("cloud_key_set", { key: keyInput.trim() })
                      .then(() => {
                        setKeyInput("");
                        return refresh();
                      })
                      .catch((e) => toast(String(e)))
                  }
                >
                  Save
                </button>
              </>
            )}
          </div>
        ) : null}
        <div className="small muted" style={{ marginTop: 6 }}>Falls back to the local model automatically when offline.</div>
      </div>
    </>
  );
}

function OptionsDialog() {
  const initial = useStore((s) => s.optionsTab);
  const [tab, setTab] = useState(initial === "dictation" ? "dictation" : "general");
  const theme = useStore((s) => s.theme);
  const pageMode = useStore((s) => s.pageMode);
  const author = useStore((s) => s.author);
  const spell = useStore((s) => s.spellcheck);
  const done = () => setState({ dialog: null, optionsTab: "general" });
  return (
    <Modal title="Options" onClose={done} width={640} footer={<button className="btn primary" onClick={done}>Done</button>}>
      <div className="tabs">
        <button className={tab === "general" ? "active" : ""} onClick={() => setTab("general")}>
          General
        </button>
        <button className={tab === "dictation" ? "active" : ""} onClick={() => setTab("dictation")}>
          Dictation & AI models
        </button>
      </div>
      {tab === "general" ? (
        <>
          <div className="grid2">
            <label className="field">
              App theme
              <select className="select" value={theme} onChange={(e) => setState({ theme: e.target.value as Theme })}>
                <option value="dark">Dark</option>
                <option value="oled">Black (OLED)</option>
                <option value="light">Light</option>
                <option value="contrast">High contrast</option>
              </select>
            </label>
            <label className="field">
              Page color
              <select className="select" value={pageMode} onChange={(e) => setState({ pageMode: e.target.value as PageMode })}>
                <option value="dark">Dark page</option>
                <option value="paper">Paper (white)</option>
                <option value="sepia">Sepia</option>
              </select>
            </label>
          </div>
          <div className="small muted">Dark page only changes how the document looks on screen. Files and printouts keep their real colors.</div>
          <label className="field">
            Your name (for comments and document properties)
            <input className="input" value={author} onChange={(e) => setState({ author: e.target.value })} />
          </label>
          <label className="check">
            <input type="checkbox" checked={spell} onChange={(e) => setState({ spellcheck: e.target.checked })} /> Check spelling as you type
          </label>
          <div className="small muted">AutoSave keeps a recovery copy every few seconds; after a crash you'll be offered to restore it.</div>
        </>
      ) : (
        <DictationSettingsPanel />
      )}
    </Modal>
  );
}

/* ---------------- Dictation test console ---------------- */

const EXAMPLES = [
  "um so the meeting is on tuesday no wait wednesday at three",
  "dear John comma new line thanks for your email period",
  "make the last sentence bold",
  "start a bulleted list",
  "replace quarterly with annual everywhere",
  "insert a table with three rows and four columns",
  "scratch that",
];

function DictationTestDialog() {
  const [text, setText] = useState("");
  const [log, setLog] = useState<{ input: string; rules: Action[]; model: Action[] | null }[]>([]);
  const run = async (t: string) => {
    if (!t.trim()) return;
    const r = await processUtterance(t);
    setLog((l) => [{ input: t, ...r }, ...l].slice(0, 20));
    setText("");
  };
  const fmt = (a: Action[]) =>
    a.map((x) => (x.type === "text" ? JSON.stringify(x.text) : x.type === "command" ? `⚙ ${x.command}${x.target ? ` → ${x.target}` : ""}${x.args && Object.keys(x.args).length ? ` ${JSON.stringify(x.args)}` : ""}` : `⚙ ${x.type}${"target" in x ? ` → ${x.target}` : ""}${x.type === "replace" ? ` "${x.find}" → "${x.replace}"${x.all ? " (all)" : ""}` : ""}`)).join("  ·  ");
  return (
    <Modal title="Dictation Test Console" onClose={close} floating width={560}>
      <div className="small muted">
        Type what you would say. It goes through the same understanding pipeline as your voice (rules{isTauri() ? " → local/cloud model" : ""}) and is applied at the cursor.
      </div>
      <div className="row">
        <input className="input" style={{ flex: 1 }} autoFocus value={text} placeholder="e.g. um the report is due friday no wait monday" onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && run(text)} />
        <button className="btn primary" onClick={() => run(text)}>
          Run
        </button>
      </div>
      <div className="row" style={{ flexWrap: "wrap", gap: 4 }}>
        {EXAMPLES.map((e) => (
          <button key={e} className="btn secondary small" onClick={() => run(e)}>
            {e.length > 34 ? `${e.slice(0, 32)}…` : e}
          </button>
        ))}
      </div>
      <div style={{ maxHeight: 240, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6 }}>
        {log.map((l, i) => (
          <div key={i} className="comment-card small">
            <div className="muted">“{l.input}”</div>
            <div>
              <b>Rules:</b> {fmt(l.rules) || "(nothing)"}
            </div>
            {l.model ? (
              <div>
                <b>Model:</b> {fmt(l.model) || "(no change)"}
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </Modal>
  );
}

/* ---------------- Shortcuts & about ---------------- */

function ShortcutsDialog() {
  const list = allCommands().filter((c) => c.shortcut);
  const groups = [...new Set(list.map((c) => c.group))];
  return (
    <Modal title="Keyboard Shortcuts" onClose={close} width={620} footer={<button className="btn primary" onClick={close}>Close</button>}>
      {groups.map((g) => (
        <div key={g}>
          <div className="small muted" style={{ margin: "6px 0" }}>
            {g}
          </div>
          <div className="kv">
            {list
              .filter((c) => c.group === g)
              .map((c) => (
                <FragmentRow key={c.id} label={c.label} kb={formatShortcut(c.shortcut)} />
              ))}
          </div>
        </div>
      ))}
    </Modal>
  );
}

function FragmentRow({ label, kb }: { label: string; kb: string }) {
  return (
    <>
      <span>{label}</span>
      <kbd>{kb}</kbd>
    </>
  );
}

function AboutDialog() {
  return (
    <Modal title="About Dictator" onClose={close} footer={<button className="btn primary" onClick={close}>Close</button>}>
      <div style={{ fontSize: 15 }}>
        <b>Dictator</b> {__APP_VERSION__}. A dark-mode word processor with private, on-device AI dictation.
      </div>
      <div className="small muted">
        Built with Tauri, React and ProseMirror (TipTap). Speech recognition: whisper.cpp (MIT). Understanding: llama.cpp (MIT) with Qwen models (Apache-2.0). DOCX output: docx (MIT). See THIRD_PARTY_NOTICES.md for all licenses.
      </div>
    </Modal>
  );
}

export function Dialogs({ editor }: { editor: Editor }) {
  const d = useStore((s) => s.dialog);
  switch (d) {
    case "find":
      return <FindReplace editor={editor} />;
    case "font":
      return <FontDialog editor={editor} />;
    case "paragraph":
      return <ParagraphDialog editor={editor} />;
    case "pageSetup":
      return <PageSetupDialog />;
    case "insertTable":
      return <InsertTableDialog editor={editor} />;
    case "link":
      return <LinkDialog editor={editor} />;
    case "symbol":
      return <SymbolDialog editor={editor} />;
    case "wordCount":
      return <WordCountDialog editor={editor} />;
    case "options":
      return <OptionsDialog />;
    case "dictationTest":
      return <DictationTestDialog />;
    case "shortcuts":
      return <ShortcutsDialog />;
    case "about":
      return <AboutDialog />;
    default:
      return null;
  }
}

