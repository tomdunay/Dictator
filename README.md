# Dictator

A dark-mode desktop word processor with Word-class formatting and **private, on-device AI dictation that understands what you mean** — "Tuesday, no wait, Wednesday" writes *Wednesday*; "make the last sentence bold" formats instead of typing.

Runs on **Windows, macOS and Linux** (Tauri 2 + Rust + React). See [PLAN.md](PLAN.md) for the full design.

## Download (Windows)

Download [installer/Dictator_0.1.3_x64-setup.exe](installer/Dictator_0.1.3_x64-setup.exe) (4 MB) and run it. Windows 10 and 11, 64-bit.

- The installer isn't code-signed yet, so Windows SmartScreen may say "Windows protected your PC": click **More info → Run anyway**.
- SHA-256: `390a73de02148f13ff8934170f913f3f6a1dee7b0e8dbc4a3741175b242104ba`
- After installing, open **Dictation → Settings** and download Whisper Base (English) plus Whisper Small (English, compact): Base shows your words instantly and Small corrects them about a second later.

## Run it

Prerequisites: Node 20+, Rust (stable), CMake, LLVM/Clang (for bindgen), and a C++ compiler (Visual Studio Build Tools on Windows, Xcode Command Line Tools on macOS, `build-essential` on Linux). Linux also needs `libwebkit2gtk-4.1-dev libasound2-dev libssl-dev`.

```sh
cd apps/desktop
npm install
npm run tauri dev        # desktop app with local dictation
npm run dev              # browser-only preview at http://localhost:1420 (no local models)
npm run release          # bump the version (0.1.1 -> 0.1.2) and build installers
npm run release:minor    # 0.1.x -> 0.2.0, then build   (release:major for 1.0.0)
npm test                 # dictation rules tests
```

## Dictation models

Nothing is bundled into the installer, so it stays small (~4 MB). The first time you dictate, open **Dictation → Settings** and download:

| Purpose | Model | Size |
|---|---|---|
| Speech → text | Whisper Base (English) / Small (English, compact) / Small / Large v3 Turbo | 148 MB – 574 MB |
| Understanding | Qwen3 1.7B or Qwen3 4B (runs in llama.cpp) | 1.8 – 2.5 GB |

Every file is pinned to a SHA-256 hash and verified after download. Audio never leaves your computer.

**Cloud mode (optional, off by default):** paste an Anthropic API key in Settings to use Claude for understanding. Only the transcript text is sent. The key is stored in the OS keychain.

## Layout

```
apps/desktop/
  src/              React UI: ribbon, editor (TipTap/ProseMirror), dialogs, dictation pipeline
  src-tauri/src/    Rust: file I/O, microphone + Whisper, local LLM sidecar, model manager, cloud
.github/workflows/  CI building installers for Windows, macOS (Intel + Apple Silicon) and Linux
```
