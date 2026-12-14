import type { Editor } from "@tiptap/core";
import type { LucideIcon } from "lucide-react";

/**
 * One registry for every action in the app. The ribbon, context menus, keyboard shortcuts,
 * command palette and the dictation intent parser all read from here (PLAN.md § 2.3).
 */
export interface Command {
  id: string;
  label: string;
  group: string;
  icon?: LucideIcon;
  /** e.g. "Mod-B", "Mod-Shift-P", "F7". Mod = Ctrl on Windows/Linux, Cmd on macOS. */
  shortcut?: string;
  /** Extra search words for the command palette. */
  keywords?: string;
  /** Example phrases; also fed to the language model as few-shot command examples. */
  voice?: string[];
  /** Command acts on a text range; dictation may pass a target such as "last_sentence". */
  takesTarget?: boolean;
  /** Needs confirmation when triggered by voice. */
  destructive?: boolean;
  run: (args?: Record<string, unknown>) => unknown;
  isActive?: () => boolean;
  isEnabled?: () => boolean;
}

const commands = new Map<string, Command>();
let editor: Editor | null = null;

export function setEditor(e: Editor | null): void {
  editor = e;
}

export function getEditor(): Editor | null {
  return editor;
}

/** For command implementations: the editor, or a no-op guard. */
export function ed(): Editor {
  if (!editor) throw new Error("Editor not ready");
  return editor;
}

export function register(list: Command[]): void {
  for (const c of list) commands.set(c.id, c);
}

export function getCommand(id: string): Command | undefined {
  return commands.get(id);
}

export function allCommands(): Command[] {
  return [...commands.values()];
}

export function runCommand(id: string, args?: Record<string, unknown>): unknown {
  const c = commands.get(id);
  if (!c) {
    console.warn(`Unknown command: ${id}`);
    return false;
  }
  if (c.isEnabled && !c.isEnabled()) return false;
  try {
    return c.run(args);
  } catch (e) {
    console.error(`Command ${id} failed`, e);
    return false;
  }
}

export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

export function formatShortcut(s?: string): string {
  if (!s) return "";
  return s
    .split("-")
    .map((k) => {
      if (k === "Mod") return isMac ? "⌘" : "Ctrl";
      if (k === "Shift") return isMac ? "⇧" : "Shift";
      if (k === "Alt") return isMac ? "⌥" : "Alt";
      if (k === "Ctrl") return isMac ? "⌃" : "Ctrl";
      return k.length === 1 ? k.toUpperCase() : k;
    })
    .join(isMac ? "" : "+");
}

export function matchesShortcut(e: KeyboardEvent, s: string): boolean {
  const parts = s.split("-");
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mods.has("Mod") !== mod) return false;
  if (mods.has("Shift") !== e.shiftKey) return false;
  if (mods.has("Alt") !== e.altKey) return false;
  if (isMac && mods.has("Ctrl") !== e.ctrlKey) return false;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const want = key.length === 1 ? key.toLowerCase() : key;
  // Use the physical key for letters/digits so Shift/AltGr layouts still match.
  if (k === want) return true;
  if (want.length === 1 && /[a-z0-9]/.test(want)) return e.code === `Key${want.toUpperCase()}` || e.code === `Digit${want}`;
  if (want === "]") return e.code === "BracketRight";
  if (want === "[") return e.code === "BracketLeft";
  if (want === "=") return e.code === "Equal";
  return false;
}
