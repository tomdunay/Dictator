import { useEffect, useState } from "react";
import { useEditor } from "@tiptap/react";
import type { Editor } from "@tiptap/core";
import { buildExtensions } from "./editor/extensions";
import { allCommands, matchesShortcut, runCommand, setEditor } from "./commands/registry";
import { registerAllCommands } from "./commands/definitions";
import { getState, setState, toast, useStore } from "./state/store";
import { Ribbon } from "./ribbon/Ribbon";
import { PageCanvas, RulerBar } from "./components/PageCanvas";
import { CommandPalette, CommentsPane, DictationHud, NavPane, StatusBar, TitleBar, Toast } from "./components/Panes";
import { Backstage } from "./components/Backstage";
import { Dialogs } from "./dialogs/Dialogs";
import { openBytes, openFile, readRecovery, restoreRecovery, clearRecovery, writeRecovery, confirmDiscard } from "./files/documents";
import type { RecoveryData } from "./files/documents";
import { trackInsertion } from "./dictation/executor";
import { isTauri } from "./files/io";
import { EditorContextMenu, RewritePanel } from "./components/Rewrite";

registerAllCommands();

const WELCOME = `<p data-style="title" class="title">Welcome to Dictator</p>
<p data-style="subtitle" class="subtitle">A dark-mode word processor that understands what you say</p>
<h1>Start talking</h1>
<p>Press <strong>Ctrl+Shift+D</strong> (⌘⇧D on a Mac) or click <strong>Dictate</strong> on the Home tab. Speak naturally: “um”s disappear, and if you say <em>“Tuesday, no wait, Wednesday”</em>, only Wednesday is written.</p>
<ul><li><p>Say <em>“new paragraph”</em>, <em>“comma”</em>, <em>“period”</em>.</p></li><li><p>Say <em>“bold that”</em>, <em>“make the last sentence italic”</em>, <em>“heading two”</em>.</p></li><li><p>Say <em>“scratch that”</em> to remove what you just said.</p></li></ul>
<h1>Everything you expect</h1>
<p>Styles, fonts, colors, lists, tables, pictures, page setup, headers and footers with page numbers, comments, find &amp; replace, word count, table of contents, and .docx in and out. Press <strong>Ctrl+Shift+P</strong> to search every command.</p>`;

export default function App() {
  const theme = useStore((s) => s.theme);
  const view = useStore((s) => s.view);
  const showRuler = useStore((s) => s.showRuler);
  const showNav = useStore((s) => s.showNav);
  const showComments = useStore((s) => s.showComments);
  const [recovery, setRecovery] = useState<RecoveryData | null>(() => readRecovery());

  const editor = useEditor({
    extensions: buildExtensions(),
    content: WELCOME,
    autofocus: "end",
    editorProps: {
      attributes: { spellcheck: "true", "aria-label": "Document", role: "textbox", "aria-multiline": "true" },
    },
    // Plugins may normalize the initial document (e.g. trailing paragraph); that is not a user edit.
    onCreate: () => {
      window.setTimeout(() => setState({ dirty: false }), 50);
    },
    onUpdate: () => {
      if (!getState().dirty) setState({ dirty: true });
    },
  });

  useEffect(() => {
    setEditor(editor);
    const untrack = trackInsertion(editor);
    return () => {
      untrack();
      setEditor(null);
    };
  }, [editor]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // Global keyboard shortcuts from the command registry.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat && !["ArrowUp", "ArrowDown"].includes(e.key)) return;
      const target = e.target as HTMLElement;
      const inField = target.matches("input, textarea, select") && !target.closest(".ProseMirror");
      // Shortcuts that TipTap already handles natively inside the editor.
      const native = new Set(["edit.undo", "edit.redo", "edit.cut", "edit.copy", "edit.paste", "edit.selectAll", "format.bold", "format.italic", "format.underline", "insert.pageBreak"]);
      for (const c of allCommands()) {
        if (!c.shortcut || !matchesShortcut(e, c.shortcut)) continue;
        if (native.has(c.id) && (inField || target.closest(".ProseMirror"))) return;
        if (inField && !/Mod-Shift-|^F\d/.test(c.shortcut)) return;
        e.preventDefault();
        runCommand(c.id);
        return;
      }
      if (e.key === "Escape" && getState().view === "focus") setState({ view: "print" });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // AutoSave to the crash-recovery slot.
  useEffect(() => {
    const id = window.setInterval(writeRecovery, 10_000);
    const onUnload = (e: BeforeUnloadEvent) => {
      writeRecovery();
      if (getState().dirty) e.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, []);

  // Format Painter: apply captured formatting to the next selection.
  useEffect(() => {
    const onUp = () => {
      const fp = getState().formatPainter;
      if (!fp || editor.state.selection.empty) return;
      const chain = editor.chain().unsetAllMarks();
      for (const [name, attrs] of Object.entries(fp.marks)) chain.setMark(name, attrs ?? undefined);
      chain.run();
      if (!fp.sticky) setState({ formatPainter: null });
    };
    const dom = editor.view.dom;
    dom.addEventListener("mouseup", onUp);
    return () => dom.removeEventListener("mouseup", onUp);
  }, [editor]);

  // Contextual Table tab: switch to it when the cursor enters a table.
  useEffect(() => {
    let wasInTable = false;
    const onSel = () => {
      const inTable = editor.isActive("table");
      if (inTable && !wasInTable) setState({ ribbonTab: "table" });
      if (!inTable && wasInTable && getState().ribbonTab === "table") setState({ ribbonTab: "home" });
      wasInTable = inTable;
    };
    editor.on("selectionUpdate", onSel);
    return () => {
      editor.off("selectionUpdate", onSel);
    };
  }, [editor]);

  // Drag & drop files onto the window to open them; images are inserted.
  useEffect(() => {
    const onDrop = async (e: DragEvent) => {
      const f = e.dataTransfer?.files?.[0];
      if (!f) return;
      if (f.type.startsWith("image/")) return; // ProseMirror/TipTap handles images in the editor
      e.preventDefault();
      if (!confirmDiscard()) return;
      try {
        await openBytes(f.name, null, new Uint8Array(await f.arrayBuffer()));
      } catch (err) {
        toast(`Could not open ${f.name}: ${(err as Error).message}`);
      }
    };
    const onOver = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragover", onOver);
    return () => {
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragover", onOver);
    };
  }, []);

  // Desktop: closing the window (title-bar X, Alt+F4, taskbar) asks before discarding unsaved work.
  useEffect(() => {
    if (!isTauri()) return;
    let un: (() => void) | undefined;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      un = await getCurrentWindow().onCloseRequested((e) => {
        if (!confirmDiscard()) e.preventDefault();
        else clearRecovery();
      });
    });
    return () => un?.();
  }, []);

  // Desktop: open a file passed on the command line / via "Open with".
  useEffect(() => {
    if (!isTauri()) return;
    void import("@tauri-apps/api/core").then(async ({ invoke }) => {
      const path = await invoke<string | null>("startup_file").catch(() => null);
      if (path) void openFile(path);
    });
  }, []);

  return (
    <div className={`app ${view === "focus" ? "focus-mode" : ""}`}>
      <TitleBar />
      <Ribbon />
      {recovery ? (
        <div className="row" style={{ background: "var(--accent-muted)", padding: "6px 12px", borderBottom: "1px solid var(--accent)" }} role="alert">
          <span style={{ flex: 1 }}>
            Dictator found unsaved work: <b>{recovery.fileName}</b> from {new Date(recovery.savedAt).toLocaleString()}.
          </span>
          <button
            className="btn primary"
            onClick={() => {
              restoreRecovery(recovery);
              setRecovery(null);
            }}
          >
            Recover
          </button>
          <button
            className="btn secondary"
            onClick={() => {
              clearRecovery();
              setRecovery(null);
            }}
          >
            Discard
          </button>
        </div>
      ) : null}
      <div className="workspace">
        {showNav ? <NavPane editor={editor} /> : null}
        <div className="canvas-wrap">
          {showRuler && (view === "print" || view === "focus") ? <RulerBar editor={editor} /> : null}
          <PageCanvas editor={editor} />
        </div>
        {showComments ? <CommentsPane editor={editor} /> : null}
      </div>
      <StatusBar editor={editor} />
      <Dialogs editor={editor as Editor} />
      <Backstage />
      <CommandPalette />
      <DictationHud />
      <EditorContextMenu editor={editor} />
      <RewritePanel />
      <Toast />
    </div>
  );
}

