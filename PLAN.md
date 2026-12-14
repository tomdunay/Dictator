# Dictator — Implementation Plan

A dark-mode desktop word processor with Microsoft Word / LibreOffice Writer feature parity and an **AI dictation** engine that understands intent, not just sounds. Everything runs **locally by default**: the speech and language models ship with the app.

> **A note on scope:** Word has had about 40 years of development. LibreOffice Writer has about 25 years and millions of lines of code. "Everything" is a multi-year target, so this plan reaches it in phases. Each phase ships a usable product, and the architecture is chosen so that nothing has to be rewritten to reach full parity.

---

## 0. Executive summary

| Decision | Choice | Why |
|---|---|---|
| Platforms | **Windows, macOS and Linux from day one**, all built from one codebase in CI | Required. See § 2.2 for the per-platform details. |
| App shell | **Tauri 2** (Rust core; system web view: WebView2 on Windows, WKWebView on macOS, WebKitGTK on Linux) | Installer about 15 MB instead of Electron's 150 MB, native performance, and the AI models run in Rust |
| Performance | All heavy work is compiled native code (Rust and C++); the hot path of the layout engine is Rust compiled to WebAssembly | C++-class speed where it matters. See § 9. |
| UI | **React 19 + TypeScript + Vite**, custom ribbon, Radix primitives, CSS variables for theming | Fast iteration, accessible primitives, and full control over dark mode |
| Editor core | **ProseMirror** (document model, transactions, undo) + **our own pagination/layout engine** | ProseMirror is the most robust structured-editing core available. Word-style pages (headers, footers, columns, footnotes) need a custom layout layer on top of it. |
| File formats | Native **.docx** (OOXML) reader and writer in Rust. **.odt** native. Everything else (.doc, .rtf, .wpd, .pages…) goes through a bundled **headless LibreOffice** converter. | Native code for the two formats that matter most, and LibreOffice's 25 years of import filters for the rest |
| Speech-to-text | **whisper.cpp** (large-v3-turbo, quantized) with **Silero VAD**. **NVIDIA Parakeet-TDT** via sherpa-onnx is an alternative for low latency. | Most accurate open models that run offline on a normal PC, with GPU acceleration (CUDA, Vulkan, Metal) and CPU fallback |
| "Understanding" layer | Local small LLM via **llama.cpp** (e.g. Qwen3-4B-Instruct or Phi-4-mini, GGUF Q4_K_M, about 2.5 GB). Optional **cloud mode** uses Claude (`claude-opus-5-5`). | This turns raw transcripts into clean, formatted text, applies self-corrections ("no wait, Tuesday"), and runs voice commands ("make that bold") |
| Storage | Native format `.dictx`: a zip of JSON document, media and an optional audio track. Full .docx is a first-class save target. | Lossless round-trip of our own features |
| Licensing | App is MIT/proprietary (your choice). LibreOffice is MPL-2.0 and used as a separate process. Model licenses are checked one by one (§ 7.9). | Keeps you clear of license problems |

---

## 1. Product vision and principles

1. **Familiar:** A Word user should find every command where they expect it (ribbon tabs, keyboard shortcuts, right-click menus).
2. **Dark by design:** Dark mode is designed from the start, not an inverted light theme. The page canvas has its own setting (dark page with light text, or a "paper" white page on a dark UI).
3. **Voice-first, keyboard-equal:** Every feature reachable by mouse is reachable by voice and by keyboard.
4. **Private by default:** Audio never leaves the machine unless the user turns on cloud mode.
5. **Fidelity:** A .docx made in Word must open, edit and save without silent loss. Unsupported elements are kept as opaque blobs and written back unchanged.
6. **Fast:** Cold start under 1.5 s. Typing latency under 16 ms on 500-page documents. Dictation finishes text under 700 ms after the speaker pauses.

---

## 2. System architecture

```
┌──────────────────────────────── Tauri WebView (TypeScript/React) ───────────────────────────────┐
│  Ribbon / Backstage / Panes / Dialogs        │   Editor                                          │
│  Command palette  ·  Status bar              │   ├─ ProseMirror state (schema, plugins, undo)    │
│  Theme engine (CSS vars)                     │   ├─ Layout engine (pagination → page boxes)      │
│  Dictation HUD (live partial text)           │   └─ Renderer (DOM pages; canvas for heavy views) │
└──────────────▲───────────────────────────────┴───────────────▲───────────────────────────────────┘
               │ Tauri IPC (commands + event channels, binary via ArrayBuffer)
┌──────────────┴──────────────────────── Rust core (src-tauri) ───────────────────────────────────┐
│ io/        docx, odt, rtf, html, md, txt, pdf export; LibreOffice bridge                         │
│ speech/    audio capture (cpal) → resampler → Silero VAD → ASR (whisper.cpp / sherpa-onnx)      │
│ nlu/       llama.cpp runtime → transcript cleanup + intent/command parser (grammar-constrained)  │
│ lang/      spellcheck (Hunspell + LanguageTool server optional), hyphenation, thesaurus         │
│ fonts/     font enumeration, shaping metrics (rustybuzz), embedding                              │
│ models/    model manager: download, verify SHA-256, version, GPU detect                         │
│ storage/   autosave, crash recovery journal, version history, recent files                      │
│ print/     print pipeline (PDF → OS spooler)                                                     │
└───────────────────────────────────────────────────────────────────────────────────────────────────┘
        │ sidecar processes
        ├─ soffice --headless  (format conversion only, launched on demand)
        └─ (optional) LanguageTool Java server for advanced grammar
```

**Why the heavy work lives in Rust:** audio, AI inference and file parsing must never block the UI thread. The webview only renders and edits.

### 2.1 Repository layout

```
dictator/
├─ apps/desktop/                 # Tauri app
│  ├─ src/                       # React UI
│  │  ├─ editor/                 # ProseMirror schema, plugins, nodeviews
│  │  ├─ layout/                 # pagination engine (pure TS, worker-capable)
│  │  ├─ ribbon/                 # tab definitions (data-driven)
│  │  ├─ commands/               # single command registry (ribbon, keys, voice, palette)
│  │  ├─ dialogs/                # Font, Paragraph, Page Setup, Find/Replace...
│  │  ├─ dictation/              # HUD, state machine, IPC client
│  │  └─ theme/                  # tokens, dark/light/high-contrast
│  └─ src-tauri/                 # Rust core (crates below are workspace members)
├─ crates/
│  ├─ dx-docx/  dx-odt/  dx-rtf/  dx-pdf/
│  ├─ dx-speech/  dx-nlu/  dx-models/
│  └─ dx-lang/
├─ models/manifest.json          # model catalog, URLs, hashes, sizes
├─ fixtures/                     # corpus of real-world .docx/.odt for fidelity tests
└─ docs/
```

### 2.2 Windows, macOS and Linux

One codebase. Over 95% of the code (all the TypeScript and nearly all the Rust) is identical on every platform. The differences are isolated behind small Rust traits in a `platform/` module.

| Area | Windows | macOS | Linux |
|---|---|---|---|
| Web view | WebView2 (Chromium, ships with Windows 11) | WKWebView (Safari engine) | WebKitGTK 4.1 |
| Supported versions | Windows 10 21H2+ / 11, x64 + ARM64 | macOS 12+, Apple Silicon + Intel (universal binary) | Ubuntu 22.04+, Debian 12+, Fedora 39+, x64 + ARM64 |
| Microphone | WASAPI (via `cpal`) | CoreAudio (via `cpal`); needs `NSMicrophoneUsageDescription` and the OS permission prompt | PipeWire / PulseAudio / ALSA (via `cpal`) |
| GPU for AI models | CUDA (NVIDIA), Vulkan (AMD/Intel/NVIDIA); CPU fallback | **Metal** (Apple Silicon is excellent for this: unified memory, fast); CPU fallback on Intel Macs | CUDA, Vulkan; CPU fallback |
| Hardware probe | DXGI | Metal device info / `sysctl` | Vulkan device enumeration, `/proc` |
| Secret storage (cloud key) | Windows Credential Manager | Keychain | Secret Service (GNOME Keyring / KWallet) |
| Bundled LibreOffice for legacy formats | Portable LibreOffice | LibreOffice .app inside the bundle | Uses the system LibreOffice if present; otherwise an optional download (AppImage) |
| Fonts | DirectWrite enumeration | CoreText | fontconfig |
| Printing | Win32 print spooler (PDF → printer) | NSPrintOperation / CUPS | CUPS |
| Global dictation into other apps (Phase 4) | SendInput / UI Automation | Accessibility API (needs the user's Accessibility permission) | X11: XTest; Wayland: limited (portal / clipboard paste) |
| Installer | MSI + NSIS `.exe`; optional Microsoft Store (MSIX) | Signed + notarized `.dmg`; optional Mac App Store | `.AppImage`, `.deb`, `.rpm`, Flatpak (Flathub) |
| Code signing | Authenticode (EV or Azure Trusted Signing) | Apple Developer ID + notarization (requires a $99/year Apple Developer account) | GPG-signed packages / repo |
| Auto-update | Tauri updater (signed) | Tauri updater (signed) | Tauri updater for AppImage; package managers for deb/rpm/Flatpak |
| Native look | Custom dark title bar, Mica backdrop | Native traffic-light buttons, `Cmd` shortcuts, app menu bar | Client-side decorations; follows the GTK dark preference |

**Keyboard shortcuts:** Registry shortcuts are written as `Mod-B`, which means Ctrl on Windows/Linux and Cmd on macOS. macOS also gets the expected menu bar (File, Edit, Format…) built from the same command registry.

**Building:**
- **CI builds all three platforms on every push** (GitHub Actions: `windows-latest`, `macos-latest` for arm64 + x64 → universal, `ubuntu-22.04` x64 and arm64 runners). Each build runs the full test suite on its own platform.
- **Locally:** you can build for the platform you are on with one command (`pnpm tauri build`). A Windows PC cannot produce a signed macOS app (Apple requires a Mac to build and sign), so macOS releases come from CI (or a Mac).
- Prerequisites per platform go into `docs/BUILDING.md`: Rust, Node + pnpm, CMake, plus Visual Studio Build Tools (Windows), Xcode command-line tools (macOS), or `libwebkit2gtk-4.1-dev`, `libasound2-dev` and friends (Linux). The optional CUDA build needs the CUDA toolkit; the default build uses Vulkan/Metal and needs no extra SDK.

**Platform risks:**
- **WebKitGTK on Linux is the slowest of the three web views.** Mitigation: the heavy work isn't in the web view anyway (§ 9), page virtualization, and Linux gets its own performance benchmarks in CI.
- WKWebView and WebKitGTK lack a few Chromium-only APIs. Rule: use only standard web APIs, and run the E2E suite on all three web views.

### 2.3 One command registry (central design decision)

Every action (Bold, Insert Table, Track Changes…) is one `Command`:

```ts
interface Command {
  id: "format.bold";
  label: "Bold";
  icon: IconName;
  shortcut?: "Mod-B";
  voice?: ["bold that", "make it bold", "bold the last sentence"];  // examples for the NLU
  args?: ZodSchema;                      // e.g. { target: Range | "selection" | "last_sentence" }
  isEnabled(state): boolean;
  isActive?(state): boolean;             // toggled state for ribbon buttons
  run(state, dispatch, args): boolean;
}
```

The ribbon, context menus, keyboard map, command palette (Ctrl+Shift+P), macro recorder **and the dictation intent parser** all read from this registry. Adding a feature in one place makes it available everywhere, including by voice.

---

## 3. Editor engine

### 3.1 Document model (ProseMirror schema, mirrors OOXML concepts)

- **Block nodes:** `section` (page setup, columns, header/footer refs), `paragraph` (style id plus direct formatting), `heading` (a paragraph with an outline level), `table`/`row`/`cell` (merges, borders, shading), `list` (multilevel numbering definitions shared like Word's `numbering.xml`), `blockquote`, `code_block`, `page_break`, `section_break`, `column_break`, `toc`, `bibliography`, `index`, `equation_block`, `frame`/`text_box`, `content_control`, `opaque` (an unknown OOXML element kept for round-trip).
- **Inline nodes:** `text`, `image` (inline or anchored with wrap mode), `shape`, `chart`, `field` (PAGE, DATE, REF, SEQ, MERGEFIELD…), `footnote_ref`, `endnote_ref`, `comment_anchor`, `bookmark`, `equation_inline`, `symbol`, `tab`, `line_break`, `soft_hyphen`, `nbsp`.
- **Marks:** bold, italic, underline (17 styles), strike, double-strike, sub/superscript, font family, size, color, highlight, char spacing/scale/position, caps/small-caps, hidden, link, `insertion`/`deletion`/`format_change` (track changes, with author and date), language, char style.
- **Styles:** A cascading style system that matches Word: document defaults → paragraph style (with `basedOn` chain) → character style → direct formatting. Styles live in document state and support linked styles.

### 3.2 Layout and pagination engine (the hardest part)

contentEditable cannot draw pages, so we build a **layout pass**:

1. **Measure:** Turn each paragraph into line boxes. Use the canvas `measureText` plus a font-metrics cache, with rustybuzz in Rust for complex scripts. Line breaking follows the Unicode line-breaking algorithm (UAX #14) plus Liang hyphenation (TeX patterns, already in LibreOffice dictionaries).
2. **Flow:** Fill page frames (page size − margins − header/footer heights) with blocks. Rules: widow/orphan control, keep-with-next, keep-lines-together, page-break-before, table row splitting, and repeating header rows.
3. **Columns and sections:** Balanced columns, different first page, different odd/even pages, link-to-previous.
4. **Floats:** Anchored images and shapes with square/tight/through/top-bottom/behind/in-front wrap. The exclusion zones narrow the line boxes.
5. **Notes:** Footnotes reserve space at the bottom of the page where they are referenced, and continue to the next page when they overflow.
6. **Fields:** Fields such as PAGE, NUMPAGES and TOC page numbers need a fixed-point loop: lay out, then update fields, then lay out again until the result stops changing (at most 3 passes).
7. **Incremental:** Each transaction marks dirty paragraphs. Only the affected pages are laid out again, and the rest moves forward from the first changed page. The work runs in a Web Worker, and visible pages get priority.
8. **Written in Rust, compiled to WebAssembly:** The layout engine (line breaking, shaping, hyphenation, page flow) is a Rust crate (`dx-layout`) built to WASM and run in the Web Worker. That gives near-native speed inside the web view on all three platforms, with identical line breaks everywhere. The same crate runs natively in the Rust core for PDF export and printing, so the screen and the PDF always match.

**Rendering:** Each page is a positioned `<div>` with absolutely placed line spans. The ProseMirror view maps the selection and caret onto them through a custom NodeView or overlay. Pages are virtualized, so only visible pages ±2 are in the DOM. For "Draft" and "Web layout" views we skip pagination.

> **Fallback if the custom layout engine slips:** Ship v1 with "continuous pages" (CSS-paginated approximation), and run full layout fidelity checks against LibreOffice-rendered PDFs. Typing is never blocked by layout.

### 3.3 Undo, collaboration readiness

- ProseMirror history, with grouped steps and a named undo list ("Undo Typing", "Undo Insert Table").
- The document model is built to be **Yjs-compatible** (y-prosemirror). Phase 5 can add real-time co-authoring without a rewrite.

---

## 4. Feature catalog (Word + LibreOffice + OpenOffice, deduplicated)

Legend: **P1** = MVP, **P2** = parity core, **P3** = advanced parity, **P4** = power/pro.

### 4.1 File (Backstage view)
| Feature | Phase |
|---|---|
| New (blank, from templates gallery: resume, letter, report, APA/MLA paper, memo, newsletter, invoice) | P1 / P2 |
| Open / Save / Save As / Save a Copy; recent files with pinning | P1 |
| AutoSave every 10 s to a recovery journal; crash recovery on next launch | P1 |
| Version history (browse and restore snapshots, compare to current) | P2 |
| Export: PDF (tagged, PDF/A, bookmarks from headings), DOCX, ODT, RTF, HTML, Markdown, TXT, EPUB | P1 (PDF/DOCX/TXT), P2 (rest) |
| Import: DOCX, DOC, ODT, OTT, RTF, HTML, MD, TXT, WPD, WPS, Pages (via LibreOffice) | P1 (DOCX/TXT/MD), P2 (rest) |
| Print with preview, page ranges, copies, collate, duplex, N-up, scale to paper | P1 |
| Document properties (title, author, tags, custom properties), statistics | P2 |
| Inspect document (remove metadata, hidden text, comments) | P3 |
| Protect: password encryption (AES-256, docx-compatible), restrict editing, mark as final | P3 |
| Digital signatures | P4 |
| Templates (.dotx/.ott) create and use; Normal template | P2 |
| Options dialog (everything below is configurable) | P1 → ongoing |

### 4.2 Home
| Feature | Phase |
|---|---|
| Clipboard: Cut, Copy, Paste (Keep Source / Merge / Text Only / Picture), Paste Special, Format Painter (single and sticky double-click), Office-style multi-item clipboard pane | P1 / P2 |
| Font: family (with live preview), size, grow/shrink, case change (Sentence, lower, UPPER, Capitalize, tOGGLE), clear formatting, B/I/U (+ underline styles/colors), strike, sub/superscript, text effects (outline, shadow, glow), highlight, font color | P1 |
| Font dialog: character spacing, scale, position, kerning, OpenType features (ligatures, number forms, stylistic sets), hidden, small caps, all caps | P2 |
| Paragraph: bullets (library + custom symbol/picture), numbering (formats: 1, a, i, A, I, 1st, One), multilevel lists (define new, link to headings), decrease/increase indent, sort, show ¶ marks, align L/C/R/Justify/Distributed, line & paragraph spacing, shading, borders | P1 |
| Paragraph dialog: indents (first-line/hanging), spacing before/after, line spacing (single/1.5/double/at least/exactly/multiple), pagination (widow/orphan, keep with next, keep lines together, page break before), suppress line numbers, don't hyphenate, tabs (left/center/right/decimal/bar, leaders) | P1 / P2 |
| Styles gallery and Styles pane: apply, modify, new from selection, update to match, style inspector, reveal formatting (Shift+F1), manage styles, style sets | P1 / P2 |
| Editing: Find (navigation pane results), Replace (match case, whole word, wildcards, regex (LibreOffice-style), format search, special chars ^p ^t), Go To, Select (all, objects, similar formatting) | P1 / P2 |

### 4.3 Insert
| Feature | Phase |
|---|---|
| Pages: cover page gallery, blank page, page break | P2 |
| Tables: grid picker, insert dialog, draw table, convert text↔table, Quick Tables, spreadsheet-like formulas (=SUM(ABOVE)) | P1 (basic), P2 (rest) |
| Illustrations: pictures (file, clipboard, drag-drop), shapes (lines, arrows, callouts, flowchart), icons library, SmartArt-style diagrams, charts (bar/line/pie/scatter, embedded data grid), screenshots | P1 (pictures), P2 (shapes/charts), P3 (SmartArt) |
| Links: hyperlink, bookmark, cross-reference (heading, figure, table, footnote, bookmark → text/number/page/above-below) | P1 (link), P2 (rest) |
| Comments | P1 |
| Header & footer: galleries, edit mode, page number formats (1, i, a, "Page X of Y"), different first/odd-even, link to previous | P1 |
| Text: text box, Quick Parts / AutoText / building blocks, WordArt, drop cap, signature line, date & time (with auto-update), object embed, text from file | P2 / P3 |
| Symbols: equation editor (LaTeX-like linear input + visual: fractions, matrices, integrals → OMML for docx, MathML for odt), symbol map with recents, special characters (em dash, ©, nbsp…) | P2 (symbols), P3 (equations) |
| Fields: insert field dialog (all common Word fields), update fields (F9), toggle field codes (Alt+F9) | P2 |
| Media: online video placeholder, audio clip (our dictation recordings) | P4 |

### 4.4 Draw (pen/touch)
Ink pen, highlighter, eraser, lasso, ink-to-shape, ink-to-math, ink replay. **P4**

### 4.5 Design
Themes (color plus font schemes, Office-compatible), style sets, paragraph spacing presets, effects, watermark (text/picture, diagonal/horizontal), page color, page borders (line and art borders). **P2**

### 4.6 Layout
| Feature | Phase |
|---|---|
| Margins (presets + custom, mirror, gutter), orientation, size (Letter, A4, Legal, A3–A6, B5, Executive, envelopes, custom) | P1 |
| Columns (1–N, presets, widths, line between, balanced), breaks (page, column, text-wrapping, section next/continuous/even/odd) | P1 (page break), P2 (rest) |
| Line numbers (continuous, per page, per section, every N lines) | P2 |
| Hyphenation (auto/manual, zone, max consecutive) | P2 |
| Indent and spacing spinners on ribbon | P1 |
| Arrange: position, wrap text, bring forward/send backward, selection pane, align, group, rotate | P2 |

### 4.7 References
| Feature | Phase |
|---|---|
| Table of contents (auto styles, custom levels, update page numbers / entire table) | P1 |
| Footnotes and endnotes (numbering formats, restart each page/section, convert between, separator) | P2 |
| Citations and bibliography (APA 7, MLA 9, Chicago 17, IEEE, Harvard, ISO 690, plus CSL style import; source manager; Zotero bridge) | P3 |
| Captions (figure/table/equation with chapter numbering), table of figures, cross-references | P2 |
| Index (mark entry, mark all, concordance file, insert index), table of authorities | P3 |
| Smart lookup / research pane (AI-assisted, local) | P4 |

### 4.8 Mailings
Envelopes, labels (Avery database), mail merge wizard (data from CSV, XLSX, ODS, Outlook/vCard contacts), merge fields, rules (IF/THEN, ASK, FILL-IN, NEXT RECORD), preview results, check errors, finish (to new document, PDF per record, print, email via SMTP or default mail client). **P3**

### 4.9 Review
| Feature | Phase |
|---|---|
| Spelling & grammar (as-you-type red/blue squiggles, F7 editor pane, custom dictionaries, ignore rules, multiple languages per document, autodetect language) | P1 (spell), P2 (grammar) |
| Thesaurus (Shift+F7), word count (live in status bar, with/without notes), readability statistics (Flesch–Kincaid) | P1 / P2 |
| Read aloud (local TTS: Piper voices), translate selection/document (local NLLB-style model or cloud) | P3 |
| Comments: new, reply threads, @mentions, resolve, delete all, show in balloons or inline, author colors | P1 |
| Track changes: on/off, display (Simple/All/No Markup/Original), balloons, lock tracking with password, reviewing pane, accept/reject (single, all, all shown, by reviewer) | P2 |
| Compare two documents and combine revisions from multiple authors | P3 |
| Protect: restrict editing (read-only, comments only, forms only, tracked changes), block authors | P3 |
| Accessibility checker (alt text, heading order, contrast, table headers) | P2 |

### 4.10 View
| Feature | Phase |
|---|---|
| Views: Print Layout, Read Mode (columns, page color, focus), Web Layout, Outline (promote/demote/collapse/move), Draft, Focus mode (hides UI; typewriter scrolling) | P1 (Print), P2 (rest) |
| Immersive reader: line focus, text spacing, syllables | P3 |
| Show: ruler, gridlines, navigation pane (headings drag-to-reorder, pages thumbnails, results) | P1 |
| Zoom (slider, 10–500%, one page, multiple pages, page width, Ctrl+wheel) | P1 |
| Window: new window, arrange all, split view, side-by-side with synchronous scrolling | P2 |
| Macros: record/run (see § 4.12) | P4 |
| Theme switch (Dark / Darker OLED / Light / High-contrast), page color mode (dark page / paper page / sepia) | P1 |

### 4.11 Contextual tabs
Table Design (styles gallery, banded rows, header row, borders painter), Table Layout (insert/delete, merge/split, autofit, cell size, alignment, text direction, repeat header rows, sort, formula, convert to text), Picture Format (crop, aspect, corrections, color, artistic effects, remove background, compress, alt text, wrap, position, size), Shape Format, Header & Footer, Equation, Chart Design/Format. **P2/P3**

### 4.12 Automation and extras (beyond Word)
| Feature | Phase |
|---|---|
| AutoCorrect (replace-as-you-type list, capitalize first letter, fix CAPS LOCK, smart quotes, auto-format lists/borders/headings, math autocorrect) | P1 |
| Autocomplete words (LibreOffice-style word completion) | P2 |
| Command palette (Ctrl+Shift+P), customizable ribbon & Quick Access Toolbar, keyboard shortcut editor | P1 (palette), P2 (rest) |
| Macros: record actions as a script (sandboxed **TypeScript/JS** using the command registry API); run, edit, assign to button/shortcut | P4 |
| Plugins/extensions API (same API as macros, permissioned) | P4 |
| Forms / content controls (text, checkbox, dropdown, date picker, repeating section) | P3 |
| Master documents / subdocuments (LibreOffice) | P4 |
| Bibliographic database, sections with password protection, conditional text, hidden paragraphs (LibreOffice) | P4 |
| Navigator (LibreOffice: headings, tables, frames, images, bookmarks, sections, links, references, indexes, comments, drawing objects) | P2 |
| Distraction-free writing, writing goals (word target, session timer), statistics dashboard | P2 |
| AI writing assistant (rewrite, shorten, expand, tone, summarize, continue) using the same local LLM as dictation | P3 |

### 4.13 Status bar
Page X of Y, word/character count (click for dialog), language, spelling status, track changes indicator, **dictation state (mic level, model in use, local/cloud)**, view buttons, zoom slider.

---

## 5. Dark mode design system

### 5.1 Tokens (CSS custom properties)

```css
:root[data-theme="dark"] {
  --bg-app:        #1b1c1f;   /* window chrome */
  --bg-ribbon:     #232428;
  --bg-ribbon-tab: #2b2d31;
  --bg-canvas:     #141518;   /* area around pages */
  --bg-panel:      #202125;
  --bg-hover:      #33353b;
  --bg-active:     #3d4048;
  --border:        #3a3c42;
  --text-primary:  #e6e6e9;
  --text-secondary:#a4a6ad;
  --text-disabled: #6b6d74;
  --accent:        #7aa2ff;   /* focus, selection, primary buttons */
  --accent-muted:  #2f3d5c;
  --danger:        #ff6b6b;  --warning: #f5c26b;  --success: #5ad19a;
  --page-bg:       #1f2023;   /* "dark page" mode */
  --page-text:     #e3e3e3;
  --squiggle-spell:#ff6b6b;  --squiggle-grammar:#6ba8ff;
  --dictation-live:#7aa2ff80;/* partial (not yet final) dictated text */
}
```

### 5.2 Rules
- **Two independent settings:** UI theme (Dark, OLED Black, Light, High-Contrast, Follow OS) and page appearance (Dark page, Paper white, Sepia).
- **Color mapping for dark pages:** Document colors are *displayed* through a perceptual transform (OKLCH lightness inversion, hue kept) so that "black text" in a .docx shows light on a dark page. The file always **stores the original colors**, so printing and exporting are unchanged. Word does this too ("Switch Modes").
- **Contrast:** WCAG AA as a minimum on all UI text. The high-contrast theme meets AAA.
- **Icons:** One monochrome SVG icon set (Fluent-style, MIT-licensed, e.g. Lucide or Fluent UI System Icons), tinted with `currentColor`.
- **Motion:** 120 ms ease-out on menus. Respect `prefers-reduced-motion`.
- **Typography for UI:** Segoe UI Variable (Windows), system-ui fallback, 13 px base.

---

## 6. File-format strategy

| Format | Read | Write | How |
|---|---|---|---|
| .docx / .dotx / .docm | ✓ | ✓ | `dx-docx` Rust crate: `quick-xml` streaming parser, maps WordprocessingML ↔ our schema. Unknown elements are kept in `opaque` nodes and written back byte-for-byte. Macros (.docm vbaProject) are kept but never executed. |
| .odt / .ott | ✓ | ✓ | `dx-odt` native (ODF 1.3) |
| .pdf | (import via LibreOffice Draw, best-effort) | ✓ | Our layout engine outputs page boxes, then `printpdf`/`krilla` (Rust) embeds subsetted fonts, tagged structure, bookmarks and links |
| .rtf | ✓ | ✓ | Native (RTF is simple), with LibreOffice fallback |
| .doc, .wpd, .wps, .pages, .lwp, .sxw | ✓ | (.doc via LO) | Bundled **LibreOffice headless** converts to .docx in a temp sandbox, then we open it natively |
| .html / .md / .txt / .epub | ✓ | ✓ | Native (comrak for Markdown, html5ever for HTML) |

**Fidelity test corpus:** About 2,000 real-world documents (public government forms, theses, Office templates, and LibreOffice's own bug-tracker attachments), each round-tripped in CI. We render both versions to PNG and compare them (pixel diff threshold), and compare the XML (normalized).

---

## 7. AI dictation: the "understands you" engine

The goal is to behave like dictating to a person who understands you. That means producing **what you mean**, not literally every sound you made:

| You say | Plain speech-to-text writes | Dictator writes |
|---|---|---|
| "um so the meeting is on Tuesday no wait Wednesday at three" | um so the meeting is on Tuesday no wait Wednesday at three | So the meeting is on Wednesday at 3:00. |
| "dear John comma new line thanks for your email period" | dear John comma new line thanks for your email period | Dear John,⏎Thanks for your email. |
| "make the last sentence bold" | make the last sentence bold | *(runs `format.bold` on last sentence)* |
| "add a bullet list with apples oranges and pears" | add a bullet list with… | • Apples • Oranges • Pears |
| "replace quarterly with annual everywhere" | … | *(runs replace-all, confirms with toast)* |
| "the API returns JSON from the K8s cluster" | the a p i returns jason from the case cluster | The API returns JSON from the K8s cluster. |

### 7.1 Pipeline

```
Mic ─► cpal capture (48 kHz) ─► resample 16 kHz mono ─► ring buffer
   ─► Silero VAD (30 ms frames)  ── speech segments ──►
   ─► Streaming ASR  ─► partial hypotheses (shown live, grey)   ─┐
                     ─► final segment + word timestamps + confidences
   ─► Context builder: last ~2 paragraphs of doc, cursor position, selection,
                       document vocabulary, user dictionary, active mode
   ─► NLU (local LLM, grammar-constrained JSON output)
        ├─ kind: "text"    → cleaned, punctuated, formatted text (+ inline marks)
        ├─ kind: "command" → { command_id, args } validated against registry Zod schema
        ├─ kind: "edit"    → { find, replace, scope }  (self-corrections, "change X to Y")
        └─ kind: "mixed"   → ordered list of the above
   ─► Executor: applies as ONE ProseMirror transaction (one undo step: "Undo Dictation")
```

### 7.2 Speech-to-text (ASR) model options

| Model | Size (quantized) | Quality | Speed | Use |
|---|---|---|---|---|
| **Whisper large-v3-turbo** (whisper.cpp, Q5_0) | ~550 MB | Excellent, 99 languages | Real-time on any modern GPU; ~1× on 8-core CPU | **Default "Accurate"** |
| **NVIDIA Parakeet-TDT-0.6B v2/v3** (sherpa-onnx) | ~650 MB | Excellent English (top of Open ASR leaderboard), true streaming | Very fast on CPU | **Default "Fast/English"** |
| Whisper base.en / small | 75–250 MB | Good | Very fast | Low-end PCs, bundled in installer |
| Distil-Whisper large-v3.5 | ~750 MB | Excellent EN | Fast | Alternative |

Whisper is not natively streaming. We use the **LocalAgreement-2** policy (the whisper-streaming approach): re-decode a sliding window every ~500 ms and commit words that agree across two consecutive passes. This gives about 1 s of latency for stable text, and partial text shows sooner. The **initial prompt** is filled with domain vocabulary (names from the doc, the user dictionary), which strongly improves accuracy on proper nouns.

### 7.3 Understanding layer (local LLM)

| Model | Size Q4_K_M | Notes |
|---|---|---|
| **Qwen3-4B-Instruct** | ~2.5 GB | **Default.** Strong instruction-following and multilingual, Apache-2.0 |
| Phi-4-mini-instruct (3.8B) | ~2.4 GB | MIT license, good English |
| Llama-3.2-3B-Instruct | ~2.0 GB | Llama community license |
| Qwen3-1.7B / Gemma-3-1B | ~1.1 / 0.8 GB | Low-RAM machines (<8 GB) |

*Check the newest small models when development starts. This field moves monthly, and the model choice is a config entry in `models/manifest.json`, not code.*

**How it runs:** `llama.cpp` is embedded through the `llama-cpp-2` Rust bindings. GPU offload uses CUDA, Vulkan (works on AMD/Intel/NVIDIA) or Metal, with CPU fallback. KV-cache reuse keeps the system prompt and document context warm, so each utterance only processes about 100 new tokens. Expected latency is **150–400 ms on GPU and 0.6–1.5 s on CPU** per utterance.

**Making a 4B model reliable:**
1. **Grammar-constrained decoding** (llama.cpp GBNF / JSON schema): output is always valid JSON, and `command_id` can only be one of the registered command IDs.
2. **Fast path first:** A deterministic rule layer handles the 80% case without the LLM: explicit punctuation words ("comma", "period", "new paragraph"), "scratch that", "undo", "select last word", and simple capitalization. The LLM is only called when the rules are unsure or the utterance looks like a command.
3. **Few-shot system prompt** built from the registry's `voice` examples, with the most relevant 20 commands retrieved per utterance by embedding similarity (small `bge-small` ONNX model, 30 MB).
4. **Fine-tune (Phase 4):** LoRA fine-tune the chosen model on a synthetic dataset (~50k pairs). The pairs come from document text → spoken-style transcript with disfluencies, self-corrections, spoken punctuation and command phrases, and the labels are produced by a large model. This is the single biggest quality lever.
5. **Safety rails:** Destructive commands (delete paragraph, replace all, close document) need a high confidence threshold or a voice/keyboard confirmation. Everything is one undo step.

### 7.4 Dictation modes (selectable, also by voice: "switch to command mode")

| Mode | Behavior |
|---|---|
| **Smart** (default) | Automatically tells text from commands; cleans fillers; applies self-corrections |
| **Verbatim** | Exact words, including "um" (for transcripts and legal use); only punctuation is inferred |
| **Command only** | Everything is treated as an editing command |
| **Spell** | Letter-by-letter ("capital D, i, c, t…"), NATO alphabet supported |
| **Transcribe file** | Drop an audio/video file → transcript with timestamps and speaker labels (diarization via pyannote-style ONNX model) |

### 7.5 UX
- **Hotkeys:** Toggle (Ctrl+Shift+D), push-to-talk (hold Right-Ctrl), plus a big mic button on the Home tab and status bar.
- **Global dictation (optional, Phase 4):** The same hotkey dictates into *any* Windows app, using the clipboard/SendInput. Off by default.
- **Live HUD:** A floating pill near the caret shows the mic level waveform, partial text in a translucent accent color, and the mode. Committed text appears in place and is then "polished" by the LLM within about 300 ms. A subtle shimmer shows the text was rewritten. Ctrl+Z restores the raw transcript.
- **Show raw transcript:** Hover any dictated span to see what was actually heard, with a confidence underline for low-confidence words (dotted amber).
- **Correction learning:** When the user edits a dictated word, the pair (heard → corrected) is added to the personal dictionary and used as ASR prompt vocabulary next time.
- **Audio retention:** Off by default. When on, audio is stored inside `.dictx` and linked to text spans (click a word to play that moment, like Word's Transcribe).

### 7.6 Optional cloud mode (highest quality)

For users who want the best understanding available, the cloud mode sends the **transcript text, not the audio**, plus the local document context to Claude:
- Model: `claude-opus-5-5` by default (the user can pick a faster or cheaper model in Settings).
- The call goes from the Rust core (raw HTTPS, since Rust has no official Anthropic SDK; alternatively a small Node sidecar using `@anthropic-ai/sdk`). Structured outputs constrain the response to the same JSON schema the local model uses, so the executor code is shared.
- The API key or sign-in is stored in the Windows Credential Manager (`keyring` crate) and never in files.
- There is a clear indicator in the status bar ("☁ Cloud") and a per-document "never send to cloud" lock.
- If the cloud is unreachable, it falls back to local automatically.

### 7.7 Model manager (download and embedding)

- `models/manifest.json` lists every model: id, role (asr/nlu/vad/embed/tts), URL (Hugging Face), size, **SHA-256**, license, minimum RAM/VRAM, and quantization.
- **Installer bundles** Silero VAD (2 MB), Whisper base.en (~75 MB), and Qwen3-1.7B Q4 (~1.1 GB). Dictation works fully offline the moment the app is installed.
- On first run, a **hardware probe** (GPU vendor/VRAM via DXGI, RAM, CPU AVX2/AVX-512) recommends a tier: *Light / Balanced / Max*. Better models download in the background with resume, checksum verification and a progress indicator.
- Models are stored in `%LOCALAPPDATA%\Dictator\models\`. They are memory-mapped (mmap) for fast load and unloaded after 10 minutes idle to free RAM/VRAM.
- An **"Offline bundle" installer** (~4 GB) contains the Balanced tier for air-gapped machines.
- Downloads come only from pinned URLs in the signed manifest and are verified by hash before loading. A model file is never executed as code: GGUF/ONNX are loaded as data only.

### 7.8 Hardware targets

| Tier | Hardware | ASR | NLU | Expected end-of-utterance → text |
|---|---|---|---|---|
| Light | 8 GB RAM, no GPU | whisper base.en / Parakeet (CPU) | rules + Qwen3-1.7B | ~1.2 s |
| Balanced | 16 GB RAM, any GPU ≥4 GB | Parakeet or large-v3-turbo | Qwen3-4B | ~0.6 s |
| Max | ≥8 GB VRAM | large-v3-turbo | 7–8B model Q4 | ~0.5 s |

### 7.9 Licensing check (before shipping)
Whisper (MIT), whisper.cpp (MIT), llama.cpp (MIT), sherpa-onnx (Apache-2.0), Silero VAD (MIT), Parakeet (CC-BY-4.0, attribution in About box), Qwen3 (Apache-2.0), Phi-4-mini (MIT), Llama 3.2 (community license, acceptable-use terms). LibreOffice (MPL-2.0, as a separate binary, unmodified). Keep an `THIRD_PARTY_NOTICES.md`.

---

## 8. Language tools

- **Spelling:** Hunspell (`zspell` or a Hunspell FFI) with LibreOffice's dictionaries (MPL/LGPL, about 100 languages). Runs in a Rust worker and checks only visible plus dirty paragraphs.
- **Grammar:** Built-in rules first. Optionally a bundled **LanguageTool** server (LGPL, Java, ~250 MB) for deep grammar. In Phase 3 the local LLM adds "polish" suggestions ("clarity", "conciseness"), shown in a separate color.
- **Hyphenation:** Liang patterns (the hyph_*.dic files from LibreOffice).
- **Thesaurus:** LibreOffice/OpenOffice MyThes files.
- **Text-to-speech (Read Aloud):** Piper (MIT, ONNX voices ~60 MB each).

---

## 9. Performance: how fast it is, and how we keep it fast

### 9.1 Where the code runs, and how fast each part is

| Part | Language / runtime | Speed class |
|---|---|---|
| Speech recognition (whisper.cpp / sherpa-onnx) | C++ with GPU kernels (CUDA / Vulkan / Metal) | **Native C++.** It's the same engine that powers most offline dictation tools. |
| Language model (llama.cpp) | C++ with GPU kernels | **Native C++** |
| Audio capture, silence detection, file parsing (.docx/.odt), PDF export, spellcheck, search across huge docs | Rust | **Same as C++.** Rust compiles to machine code via LLVM, the same backend as clang. |
| Page layout engine (`dx-layout`) | Rust → WebAssembly in a worker | **~1.2–2× slower than native C++.** Still far faster than JavaScript, and it runs off the UI thread. |
| Editor model, ribbon, dialogs | TypeScript in the system web view | **Like VS Code, Slack, Figma's UI:** JIT-compiled JavaScript. Fast enough for UI, which only has to react within one frame (16 ms). |

**In short:** Everything that is computationally heavy (AI, audio, parsing, layout) runs at C++ speed or near it. The interface layer is web technology, which is the one place a pure C++ app (like Word itself or LibreOffice) is a bit leaner. That costs a little memory (~80–150 MB for the web view), not noticeable responsiveness, as long as we keep to the budgets below.

### 9.2 Why not write the whole app in C++?

A fully native UI (Qt in C++, or a native Rust UI toolkit) would save roughly 100 MB of RAM and a few milliseconds of startup. But it would mean writing a rich-text editor, ribbon, dialogs and accessibility support from scratch for three platforms, roughly **2–3× the UI engineering effort**. Editing in web views is proven at Word's own scale: Word for the web, Google Docs and Notion all run in one. The plan puts native code exactly where speed is noticeable and uses the web view where development speed matters.

### 9.3 Speed rules (enforced in code review and CI)

1. **The UI thread never waits.** File I/O, AI, spellcheck and layout always run in Rust threads or Web Workers. The UI shows results when they arrive.
2. **Only render what is visible.** Pages outside the viewport ±2 are not in the DOM; a 1,000-page document costs the same to scroll as a 10-page one.
3. **Incremental everything.** Typing re-lays-out only the current paragraph (and the pages after it when line counts change); spellcheck re-checks only changed words.
4. **Binary IPC.** Large data (document bytes, audio, page layouts) crosses from Rust to the UI as binary buffers, not JSON.
5. **Models stay warm.** Speech and language models are memory-mapped and pre-loaded when the mic button is hovered, so the first dictation isn't slow.
6. **Benchmarks in CI on all three platforms.** A pull request that makes a budget below slower by more than 10% fails.

### 9.4 Budgets

| Metric | Budget |
|---|---|
| Cold start to editable blank doc | < 1.0 s (Windows/macOS), < 1.5 s (Linux) |
| Open 100-page .docx | < 1.0 s to first page, full layout < 2 s |
| Keystroke → paint | < 16 ms (p95) at 500 pages, i.e. within one screen refresh |
| Scrolling | 60 fps (120 fps on ProMotion/high-refresh screens) |
| Memory, 100-page doc, no models loaded | < 250 MB |
| Dictation end-of-speech → committed text | < 700 ms (Balanced tier); < 400 ms on Apple Silicon / NVIDIA GPU |
| Installer | < 1.3 GB (with Light models), ~20 MB "web installer" |

Practices: Rust `clippy -D warnings`, TS `strict`, ESLint, Prettier. Use property-based tests (proptest/fast-check) for the document model. Run benchmarks in CI with regression alerts. Report crashes with **opt-in** telemetry only (Sentry self-hosted or none).

---

## 10. Testing strategy

1. **Unit:** Commands, schema transforms, style cascade, OOXML mappers (Rust `cargo test`, Vitest).
2. **Fidelity:** The 2,000-document corpus. Round-trip XML diff plus rendered-page pixel diff against LibreOffice's PDF render and (on a Windows CI runner with Office) Word's PDF export.
3. **E2E:** Playwright driving the Tauri app through WebDriver, covering the ribbon flows, dialogs and keyboard shortcuts.
4. **Dictation eval suite** (the most important for the AI part):
   - ~1,000 recorded utterances with gold outputs, from diverse accents, noisy environments and a wide range of vocabulary.
   - Metrics: **WER** (ASR), **Formatted-Text Accuracy** (exact match after the NLU), **Command Intent Accuracy**, **false-command rate** (text wrongly run as a command: target < 0.5%), and latency p50/p95.
   - Runs on every model or prompt change, with results tracked over time, so model swaps are decided by numbers.
5. **Accessibility:** axe-core automated, plus manual NVDA/Narrator passes. Every ribbon control has keyboard access with KeyTips (Alt sequences like Word).
6. **Soak:** 8-hour dictation session for memory leaks; 1,000-page document stress.

---

## 11. Security and privacy

- Tauri capability allow-list: the webview can call only the declared Rust commands, there is no arbitrary filesystem access from JS, and CSP is strict.
- Documents are parsed in Rust (memory-safe). The LibreOffice conversion runs in a temp directory as a separate low-integrity process with a timeout.
- .docm macros are **never** run. Our own macros run in a sandboxed JS realm with no filesystem or network access by default.
- Signed installers (Authenticode, EV cert) and a signed update feed (Tauri updater with ed25519).
- Microphone use is shown by the OS indicator plus our status bar. Audio is processed in memory and discarded unless audio retention is on.

---

## 12. Delivery roadmap

Assuming a **small team** (2 senior full-stack/Rust, 1 editor/layout specialist, 1 ML engineer, 1 designer, part-time QA). One senior developer working with AI coding help roughly doubles these durations.

### Phase 0: Foundations (weeks 1–4)
- Tauri + React + Vite scaffold, CI building and testing on Windows, macOS and Linux from the first commit, signed dev builds.
- `platform/` module with the per-OS traits from § 2.2 (audio, GPU probe, keyring, fonts, print), each with a working implementation on all three platforms.
- Theme engine with dark tokens, app shell, ribbon framework (data-driven from the command registry), Backstage skeleton.
- ProseMirror schema v1 and the command registry.
- **Spike:** pagination engine prototype (paragraphs + page breaks + margins) and a decision point on it.
- **Spike:** whisper.cpp + Silero VAD in Rust, streaming partials to the UI.

### Phase 1: MVP "Writer + Smart Dictation" (weeks 5–16)
- Every **P1** feature in § 4: text formatting, paragraphs, lists, styles, tables (basic), images, headers/footers, page numbers, TOC, find/replace, comments, spellcheck, print, PDF export, DOCX/TXT/MD import and export, autosave and recovery.
- Dictation: Smart + Verbatim modes, rules fast path, local NLU (Qwen3-1.7B/4B), basic voice commands (formatting, navigation, selection, undo, punctuation, lists), live HUD, model manager with tiers.
- Installers for all three platforms: MSI/NSIS, notarized universal .dmg, AppImage + .deb + .rpm (Flatpak in Phase 2).
- **Exit criteria:** On Windows, macOS and Linux alike, you can write a 20-page report entirely by voice, and Word opens the result with no visible differences.

### Phase 2: Parity core (months 5–9)
- All **P2** features: track changes, footnotes, sections and columns, captions and cross-refs, shapes, charts, styles pane, navigation pane/Navigator, outline view, read mode, ODT/RTF/HTML/EPUB, LibreOffice bridge for legacy formats, grammar, templates, version history, the customizable ribbon and QAT.
- Dictation: command coverage for every P2 command, correction learning, cloud mode, Parakeet option, file transcription.
- Fidelity corpus pass rate ≥ 95%.

### Phase 3: Advanced parity (months 10–15)
- Equations, citations/bibliography (CSL), index, mail merge, compare/combine, protection, content controls/forms, SmartArt-style diagrams, Read Aloud, translation, the AI writing assistant, accessibility checker hardening.
- Dictation: LoRA fine-tuned NLU model, diarization, multilingual dictation with automatic language switching.

### Phase 4: Pro and ecosystem (months 16+)
- Macros and the plugin API, ink/Draw tab, global dictation in any app, master documents, real-time collaboration (Yjs + optional sync server), mobile/tablet companion.

### Implementation status (December 2026)

Built in `apps/desktop`:

| Area | Done | Not yet |
|---|---|---|
| Shell | Tauri 2 app, dark/OLED/light/high-contrast themes, dark/paper/sepia page modes, ribbon (Home, Insert, Layout, References, Review, View, Dictation, contextual Table), Backstage with 7 templates, command palette, ~130 commands with shortcuts, status bar, zoom, focus/read/web views | Customizable ribbon/QAT, Flatpak |
| Editor | Fonts, sizes, colors, highlight, case, styles (Normal, Title, Subtitle, H1–H6, Quote, Code), paragraph dialog (indents, spacing, line spacing, keep with next, page break before), ruler with draggable indents, lists and checklists, tables (merge, split, header rows, resize), images, links, symbols, page breaks, live table of contents, find/replace (regex, whole word, case), comments with replies, word count with readability, format painter, read aloud | Track changes, footnotes, sections/columns, equations, citations, mail merge |
| Layout | Block-level pagination with real page sheets, page size/orientation/margins, headers/footers with {PAGE}/{PAGES}/{TITLE}/{DATE}, different first page, print/PDF via the system print dialog | Splitting a single block across pages (the Rust `dx-layout` engine) |
| Files | .dictx (native), .docx import (native, mammoth fallback) and export, HTML, Markdown, TXT; .doc/.odt/.rtf/.wpd/.pages through a local LibreOffice; atomic saves; autosave crash recovery; recent files; drag-and-drop | ODT/EPUB export, version history |
| Dictation | Microphone → 16 kHz → voice detection → whisper.cpp; rules engine (fillers, self-corrections, spoken punctuation, ~40 commands); local Qwen3 via a pinned llama.cpp sidecar with JSON-schema output; optional Claude cloud mode (key in OS keychain); "scratch that", targets (last word/sentence/paragraph), live HUD, Test Console; model manager with SHA-256-pinned downloads and hardware tiers | Silero VAD, Parakeet, correction learning, LoRA fine-tune |
| Delivery | CI matrix for Windows, macOS (Intel + Apple Silicon) and Linux producing installers | Code signing and notarization (needs certificates) |

---

## 13. Top risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| Custom pagination engine is late or buggy | High | Spike it in Phase 0. Fallback continuous-page mode. Compare against LibreOffice renders continuously. |
| DOCX fidelity gaps | High | `opaque` passthrough nodes, a large real-world corpus, and LibreOffice as a fallback importer |
| Small local LLM misreads commands (runs a command when you meant text) | High | Rules fast path, grammar-constrained output, confirmation for destructive actions, single-step undo, false-command eval metric, and the LoRA fine-tune |
| Low-end PCs too slow for AI | Medium | Tiering, the Light tier, and cloud mode |
| Model download size scares users | Medium | Small bundled starter models with background upgrade, and an offline bundle |
| Scope creep ("everything in Word") | High | The phase gates above. Parity is measured by the feature matrix in § 4, tracked as issues. |
| A platform falls behind (bugs found only on Mac or Linux) | Medium | CI builds and tests all three on every push; E2E suite runs on all three web views; no feature counts as done until it works on all three |
| WebKitGTK (Linux) slower than the other web views | Medium | Heavy work kept out of the web view (§ 9), per-platform benchmarks, virtualization |
| Font metric differences vs Word (line breaks differ) | Medium | Use the same fonts (metric-compatible Carlito/Caladea for Calibri/Cambria when missing), and Word-compatible line-height rules |

---

## 14. First two weeks: concrete tasks

1. `git init`, monorepo with pnpm workspaces + Cargo workspace, Tauri 2 app `apps/desktop`.
2. CI: lint, test and build on Windows (MSI/NSIS), macOS (universal .dmg) and Linux (AppImage/.deb) on every push. `docs/BUILDING.md` with per-platform prerequisites.
3. Theme tokens (§ 5.1), app shell layout: title bar (custom, dark), ribbon area, canvas, status bar.
4. Command registry + 10 commands (bold, italic, underline, headings 1–3, bullets, numbering, undo, redo) wired to ribbon, keyboard and command palette.
5. ProseMirror editor in a single "page" div (no pagination yet), with styles cascade v0.
6. Rust `dx-speech` crate: cpal capture → Silero VAD → whisper.cpp (base.en) → emit `dictation://partial` and `dictation://final` events. Mic button in the UI that inserts final text at the cursor.
7. `dx-docx` crate: read paragraphs, runs and basic formatting; write them back; round-trip test on 20 fixture files.
8. `dx-layout` crate skeleton (Rust → WASM): break one paragraph into lines with real font metrics, render it in the page view; benchmark on all three platforms.
9. Decision memo after the pagination spike: custom engine (go/no-go) with measured numbers from all three platforms.

---

## 15. Open decisions for you

1. ~~**Platforms**~~: **Decided:** Windows, macOS and Linux from day one (§ 2.2).
2. **Apple Developer account:** Shipping a Mac app that opens without security warnings needs an Apple Developer account ($99/year) for signing and notarization. Unsigned builds still work for your own use (right-click → Open).
3. **Cloud mode:** Include it in v1, or keep v1 strictly offline?
4. **Distribution:** Free/open source, or commercial (affects licensing of models like Llama and the LibreOffice bridge)?
5. **Name and branding:** "Dictator" is the working folder name. You may want a different product name for release.
