import { useSyncExternalStore } from "react";

export type Theme = "dark" | "oled" | "light" | "contrast";
export type PageMode = "dark" | "paper" | "sepia";
export type ViewMode = "print" | "web" | "focus" | "read";
export type PaperSizeId = "letter" | "legal" | "a4" | "a5" | "a3" | "executive" | "b5";
export type DialogId =
  | "find"
  | "font"
  | "paragraph"
  | "pageSetup"
  | "insertTable"
  | "symbol"
  | "link"
  | "wordCount"
  | "options"
  | "dictationTest"
  | "about"
  | "shortcuts"
  | "image";

export const PAPER_SIZES: Record<PaperSizeId, { label: string; w: number; h: number }> = {
  letter: { label: "Letter (8.5 × 11 in)", w: 8.5, h: 11 },
  legal: { label: "Legal (8.5 × 14 in)", w: 8.5, h: 14 },
  a4: { label: "A4 (210 × 297 mm)", w: 8.27, h: 11.69 },
  a5: { label: "A5 (148 × 210 mm)", w: 5.83, h: 8.27 },
  a3: { label: "A3 (297 × 420 mm)", w: 11.69, h: 16.54 },
  executive: { label: "Executive (7.25 × 10.5 in)", w: 7.25, h: 10.5 },
  b5: { label: "B5 (176 × 250 mm)", w: 6.93, h: 9.84 },
};

export const DPI = 96;

export interface Margins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface PageSetup {
  size: PaperSizeId;
  orientation: "portrait" | "landscape";
  /** inches */
  margins: Margins;
  /** Header/footer text. Tokens: {PAGE} {PAGES} {TITLE} {DATE} */
  header: string;
  footer: string;
  differentFirstPage: boolean;
}

export interface CommentReply {
  author: string;
  date: string;
  text: string;
}
export interface CommentItem {
  id: string;
  author: string;
  date: string;
  text: string;
  quote: string;
  resolved: boolean;
  replies: CommentReply[];
}

export type DictationMode = "smart" | "verbatim" | "command";
export type DictationStatus = "off" | "starting" | "listening" | "processing" | "error";
export type AsrModelId = "whisper-base.en" | "whisper-small.en-q5" | "whisper-small" | "whisper-large-v3-turbo";
export type NluModelId = "none" | "qwen3-1.7b" | "qwen3-4b";

export interface DictationSettings {
  mode: DictationMode;
  asrModel: AsrModelId;
  nluModel: NluModelId;
  /** Send transcript text (never audio) to Claude for the best understanding. */
  cloudEnabled: boolean;
  cloudModel: string;
  language: string;
  removeFillers: boolean;
  /** Names and jargon to help speech recognition, separated by commas or new lines. */
  vocabulary: string;
  confirmDestructive: boolean;
  inputDevice: string | null;
}

export interface DictationState {
  status: DictationStatus;
  level: number;
  partial: string;
  lastHeard: string;
  engine: "local" | "cloud" | "browser" | "none";
  error: string | null;
  /** Microphone in use, as reported by the engine. */
  device: string;
  /** True while the engine hears speech. */
  speaking: boolean;
  /** Non-fatal problem worth showing (silent microphone, slow model). */
  warning: string | null;
}

export interface AppState {
  theme: Theme;
  pageMode: PageMode;
  view: ViewMode;
  zoom: number;
  showRuler: boolean;
  showNav: boolean;
  showComments: boolean;
  showMarks: boolean;
  spellcheck: boolean;
  pageSetup: PageSetup;
  filePath: string | null;
  fileName: string;
  dirty: boolean;
  comments: CommentItem[];
  dialog: DialogId | null;
  /** Pre-filled search text when opening Find (e.g. from a voice command). */
  findQuery: string;
  /** Which tab the Options dialog opens on. */
  optionsTab: string;
  backstage: boolean;
  palette: boolean;
  ribbonTab: string;
  toast: { id: number; text: string } | null;
  pageInfo: { current: number; total: number };
  formatPainter: { marks: Record<string, Record<string, unknown> | null>; sticky: boolean } | null;
  author: string;
  dictation: DictationState;
  dictationSettings: DictationSettings;
  recentFiles: string[];
}

const PERSIST_KEY = "dictator.settings.v1";
type Persisted = Pick<
  AppState,
  "theme" | "pageMode" | "zoom" | "showRuler" | "showNav" | "spellcheck" | "author" | "dictationSettings" | "recentFiles"
>;

export const defaultPageSetup: PageSetup = {
  size: "letter",
  orientation: "portrait",
  margins: { top: 1, right: 1, bottom: 1, left: 1 },
  header: "",
  footer: "Page {PAGE} of {PAGES}",
  differentFirstPage: false,
};

const defaults: AppState = {
  theme: "dark",
  pageMode: "dark",
  view: "print",
  zoom: 1,
  showRuler: true,
  showNav: false,
  showComments: false,
  showMarks: false,
  spellcheck: true,
  pageSetup: defaultPageSetup,
  filePath: null,
  fileName: "Document1",
  dirty: false,
  comments: [],
  dialog: null,
  findQuery: "",
  optionsTab: "general",
  backstage: false,
  palette: false,
  ribbonTab: "home",
  toast: null,
  pageInfo: { current: 1, total: 1 },
  formatPainter: null,
  author: "Me",
  dictation: { status: "off", level: 0, partial: "", lastHeard: "", engine: "none", error: null, device: "", speaking: false, warning: null },
  dictationSettings: {
    mode: "smart",
    asrModel: "whisper-base.en",
    nluModel: "qwen3-1.7b",
    cloudEnabled: false,
    cloudModel: "claude-opus-5-5",
    language: "en",
    removeFillers: true,
    vocabulary: "",
    confirmDestructive: true,
    inputDevice: null,
  },
  recentFiles: [],
};

function loadPersisted(): Partial<Persisted> {
  try {
    const raw = localStorage.getItem(PERSIST_KEY);
    return raw ? (JSON.parse(raw) as Partial<Persisted>) : {};
  } catch {
    return {};
  }
}

let state: AppState = (() => {
  const p = loadPersisted();
  return {
    ...defaults,
    ...p,
    dictationSettings: { ...defaults.dictationSettings, ...(p.dictationSettings ?? {}) },
  };
})();

const listeners = new Set<() => void>();

export function getState(): AppState {
  return state;
}

export function setState(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void {
  const p = typeof patch === "function" ? patch(state) : patch;
  state = { ...state, ...p };
  persist();
  listeners.forEach((l) => l());
}

let persistTimer: number | undefined;
function persist() {
  window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    const p: Persisted = {
      theme: state.theme,
      pageMode: state.pageMode,
      zoom: state.zoom,
      showRuler: state.showRuler,
      showNav: state.showNav,
      spellcheck: state.spellcheck,
      author: state.author,
      dictationSettings: state.dictationSettings,
      recentFiles: state.recentFiles,
    };
    try {
      localStorage.setItem(PERSIST_KEY, JSON.stringify(p));
    } catch {
      /* storage full or unavailable: settings just won't persist */
    }
  }, 300);
}

export function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useStore<T>(selector: (s: AppState) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state));
}

export function setDictation(patch: Partial<DictationState>): void {
  setState((s) => ({ dictation: { ...s.dictation, ...patch } }));
}

export function setDictationSettings(patch: Partial<DictationSettings>): void {
  setState((s) => ({ dictationSettings: { ...s.dictationSettings, ...patch } }));
}

let toastSeq = 0;
export function toast(text: string): void {
  const id = ++toastSeq;
  setState({ toast: { id, text } });
  window.setTimeout(() => {
    if (getState().toast?.id === id) setState({ toast: null });
  }, 3500);
}

export function pageSizePx(ps: PageSetup): { w: number; h: number } {
  const s = PAPER_SIZES[ps.size];
  const w = s.w * DPI;
  const h = s.h * DPI;
  return ps.orientation === "portrait" ? { w, h } : { w: h, h: w };
}
