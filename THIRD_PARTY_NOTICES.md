# Third-party notices

Dictator is built on these open-source projects (licenses in their repositories):

| Component | License | Use |
|---|---|---|
| Tauri | MIT / Apache-2.0 | Desktop shell |
| React | MIT | UI |
| TipTap / ProseMirror | MIT | Editor engine |
| lucide-react | ISC | Icons |
| docx | MIT | .docx export |
| mammoth | BSD-2-Clause | .docx import fallback |
| fflate | MIT | ZIP for .docx/.dictx |
| marked, turndown | MIT | Markdown |
| whisper.cpp / whisper-rs | MIT / Unlicense | Speech recognition |
| cpal | Apache-2.0 | Audio capture |
| llama.cpp (llama-server, downloaded on demand) | MIT | Local language model runtime |
| reqwest, tokio, serde, sha2, keyring, sysinfo, zip, flate2, tar, tempfile | MIT / Apache-2.0 | Back end |

Models downloaded on demand (not bundled):

| Model | License |
|---|---|
| OpenAI Whisper (ggml conversions by ggerganov) | MIT |
| Qwen3 1.7B / 4B (GGUF by Qwen) | Apache-2.0 |
