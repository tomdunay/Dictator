//! Understanding layer (PLAN.md § 7.2–7.5): turns a transcript into editor actions.
//!
//! Local: a llama.cpp `llama-server` sidecar on 127.0.0.1 runs the downloaded Qwen model with
//! JSON-schema-constrained output. Cloud (optional, off by default): Claude via the Messages API,
//! with structured outputs. Only text is sent to the cloud, never audio. The API key is kept in
//! the OS keychain.

use serde::Deserialize;
use serde_json::{json, Value};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::AppHandle;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NluCommand {
    id: String,
    label: String,
    examples: Vec<String>,
    takes_target: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NluRequest {
    transcript: String,
    context_before: String,
    selection: String,
    rules_draft: String,
    mode: String,
    language: String,
    commands: Vec<NluCommand>,
    local_model: String,
    use_cloud: bool,
    cloud_model: String,
    /// Only load the model and pre-read the fixed part of the prompt; no answer needed.
    #[serde(default)]
    warm_up: bool,
}

const TARGETS: [&str; 5] = ["selection", "last_word", "last_sentence", "last_paragraph", "all"];

pub fn actions_schema() -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["actions"],
        "properties": {
            "actions": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["type"],
                    "properties": {
                        "type": { "type": "string", "enum": ["text", "newParagraph", "newLine", "command", "replace", "select", "delete", "undoDictation", "stop", "cursor"] },
                        "text": { "type": "string" },
                        "command": { "type": "string" },
                        "target": { "type": "string", "enum": TARGETS },
                        "find": { "type": "string" },
                        "replace": { "type": "string" },
                        "all": { "type": "boolean" },
                        "to": { "type": "string", "enum": ["start", "end"] },
                        "level": { "type": "integer" }
                    }
                }
            }
        }
    })
}

const SYSTEM: &str = r#"You are the dictation engine inside a word processor. The user speaks; you receive the speech-recognition transcript and decide what they meant: text to type, edits, or formatting commands. Reply with JSON only: {"actions":[...]}.

Action types:
- {"type":"text","text":"..."}: insert text at the cursor. Start with a space when it continues a sentence that is already there; capitalize after sentence ends.
- {"type":"newParagraph"} / {"type":"newLine"}
- {"type":"command","command":"<id>","target":"<target>"}: run an editor command from the list. Targets: selection, last_word, last_sentence, last_paragraph, all. Use "level" for headings when needed.
- {"type":"replace","find":"...","replace":"...","all":true|false}: change existing words.
- {"type":"select","target":"..."} / {"type":"delete","target":"..."}
- {"type":"undoDictation"}: remove what was just dictated ("scratch that").
- {"type":"cursor","to":"start"|"end"}
- {"type":"stop"}: stop dictation.

Rules:
1. Write what the speaker MEANT. Remove fillers (um, uh, you know, like as filler), false starts and stutters. When they correct themselves ("Tuesday, no wait, Wednesday", "five, I mean six", "actually make that"), keep only the correction.
2. Spoken punctuation and layout become symbols: "comma", "period"/"full stop", "question mark", "new line", "new paragraph", "open quote"/"close quote", etc. Otherwise add natural punctuation yourself.
3. Only treat the speech as a command when it is clearly an instruction to the editor ("make that bold", "delete the last sentence", "change Monday to Friday everywhere", "start a numbered list"). Content that merely mentions formatting is text.
4. Never invent content or answer questions; you only transcribe and edit. Keep the speaker's wording and language.
5. Spell out numbers, dates and names as people normally write them.
6. "draft" is a quick rule-based cleanup of the same transcript; improve on it, don't just copy it.
7. If the mode is "command", only output commands (no text). If the transcript is noise, output {"actions":[]}.

Examples:
"um so the meeting is on tuesday no wait wednesday at three" → {"actions":[{"type":"text","text":"So the meeting is on Wednesday at 3."}]}
"make the last sentence bold" → {"actions":[{"type":"command","command":"format.bold","target":"last_sentence"}]}
"replace quarterly with annual everywhere" → {"actions":[{"type":"replace","find":"quarterly","replace":"annual","all":true}]}
"dear john comma new line thanks for the update" → {"actions":[{"type":"text","text":"Dear John,"},{"type":"newLine"},{"type":"text","text":"Thanks for the update."}]}"#;

fn user_message(r: &NluRequest) -> String {
    let commands: Vec<String> = r
        .commands
        .iter()
        .map(|c| {
            let ex = c.examples.iter().take(2).cloned().collect::<Vec<_>>().join(" | ");
            format!("{} — {}{} (e.g. {})", c.id, c.label, if c.takes_target { " [target]" } else { "" }, ex)
        })
        .collect();
    let ctx: String = {
        let chars: Vec<char> = r.context_before.chars().collect();
        chars[chars.len().saturating_sub(600)..].iter().collect()
    };
    format!(
        "Commands:\n{}\n\nMode: {}\nLanguage: {}\nText before the cursor: «{}»\nSelected text: «{}»\nDraft: «{}»\nTranscript: «{}»",
        commands.join("\n"),
        r.mode,
        r.language,
        ctx,
        r.selection.chars().take(400).collect::<String>(),
        r.rules_draft,
        r.transcript
    )
}

#[tauri::command]
pub async fn nlu_process(app: AppHandle, request: NluRequest) -> Result<String, String> {
    if request.use_cloud {
        if let Some(key) = get_key() {
            match cloud(&request, &key).await {
                Ok(s) => return Ok(s),
                Err(e) => {
                    eprintln!("cloud understanding failed, using local model: {e}");
                    if request.local_model == "none" {
                        return Err(e);
                    }
                }
            }
        } else if request.local_model == "none" {
            return Err("Cloud mode is on but no API key is saved.".into());
        }
    }
    if request.local_model == "none" {
        return Err("No understanding model selected.".into());
    }
    local(&app, &request).await
}

/* ---------------- Local: llama.cpp server sidecar ---------------- */

struct Server {
    child: Child,
    port: u16,
    model: String,
}

static SERVER: Mutex<Option<Server>> = Mutex::new(None);
static START_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn shutdown_server() {
    if let Some(mut s) = SERVER.lock().unwrap().take() {
        let _ = s.child.kill();
        let _ = s.child.wait();
    }
}

pub(crate) fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(concat!("Dictator/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(60))
        .build()
        .expect("http client")
}

pub(crate) async fn ensure_server(app: &AppHandle, model_id: &str) -> Result<u16, String> {
    let _guard = START_LOCK.lock().await;
    {
        let mut g = SERVER.lock().unwrap();
        if let Some(s) = g.as_mut() {
            let alive = matches!(s.child.try_wait(), Ok(None));
            if alive && s.model == model_id {
                return Ok(s.port);
            }
        }
    }
    shutdown_server();
    let model = crate::models::model_path(app, model_id)?;
    if !model.exists() {
        return Err("The understanding model is not downloaded yet.".into());
    }
    let exe = crate::models::llama_server_path(app).ok_or("The language runtime is not downloaded yet.")?;
    let port = std::net::TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port()).map_err(|e| e.to_string())?;
    // Use half the logical cores so speech recognition stays fast while the model thinks.
    let threads = (std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4) / 2).clamp(1, 4);
    let mut cmd = Command::new(&exe);
    cmd.arg("-m")
        .arg(&model)
        .args(["--host", "127.0.0.1", "--port", &port.to_string(), "-c", "4096", "--jinja", "-t", &threads.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some(dir) = exe.parent() {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let child = cmd.spawn().map_err(|e| format!("Could not start the language runtime: {e}"))?;
    *SERVER.lock().unwrap() = Some(Server { child, port, model: model_id.to_string() });

    // Wait for the model to load (/health returns 200 once ready).
    let client = http();
    let deadline = std::time::Instant::now() + Duration::from_secs(90);
    loop {
        if let Some(s) = SERVER.lock().unwrap().as_mut() {
            if let Ok(Some(status)) = s.child.try_wait() {
                return Err(format!("The language runtime exited while loading ({status})."));
            }
        }
        if let Ok(r) = client.get(format!("http://127.0.0.1:{port}/health")).timeout(Duration::from_secs(2)).send().await {
            if r.status().is_success() {
                return Ok(port);
            }
        }
        if std::time::Instant::now() > deadline {
            shutdown_server();
            return Err("The language model took too long to load.".into());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

async fn local(app: &AppHandle, r: &NluRequest) -> Result<String, String> {
    let port = ensure_server(app, &r.local_model).await?;
    if r.warm_up {
        // The instructions and command list come first in every request, so llama-server
        // keeps them cached and later requests only read the new sentence.
        let body = json!({
            "messages": [ { "role": "system", "content": SYSTEM }, { "role": "user", "content": user_message(r) } ],
            "max_tokens": 1,
            "chat_template_kwargs": { "enable_thinking": false }
        });
        let _ = http().post(format!("http://127.0.0.1:{port}/v1/chat/completions")).header("content-type", "application/json").body(body.to_string()).send().await;
        return Ok(r#"{"actions":[]}"#.into());
    }
    let body = json!({
        "messages": [
            { "role": "system", "content": SYSTEM },
            { "role": "user", "content": user_message(r) }
        ],
        "temperature": 0.1,
        "max_tokens": 600,
        "response_format": { "type": "json_schema", "json_schema": { "name": "actions", "schema": actions_schema() } },
        "chat_template_kwargs": { "enable_thinking": false }
    });
    let resp = http()
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("Language runtime error: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!("Language runtime error: HTTP {status}: {}", text.chars().take(300).collect::<String>()));
    }
    let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let content = v["choices"][0]["message"]["content"].as_str().unwrap_or("").to_string();
    Ok(strip_think(&content))
}

fn strip_think(s: &str) -> String {
    match (s.find("<think>"), s.find("</think>")) {
        (Some(_), Some(end)) => s[end + 8..].trim().to_string(),
        _ => s.trim().to_string(),
    }
}

/* ---------------- Cloud: Claude (optional) ---------------- */

const KEY_SERVICE: &str = "app.dictator.desktop";
const KEY_USER: &str = "anthropic-api-key";

pub(crate) fn get_key() -> Option<String> {
    keyring::Entry::new(KEY_SERVICE, KEY_USER).ok()?.get_password().ok().filter(|k| !k.is_empty())
}

#[tauri::command]
pub fn cloud_key_status() -> bool {
    get_key().is_some()
}

#[tauri::command]
pub fn cloud_key_set(key: Option<String>) -> Result<(), String> {
    let entry = keyring::Entry::new(KEY_SERVICE, KEY_USER).map_err(|e| e.to_string())?;
    match key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty()) {
        Some(k) => entry.set_password(&k).map_err(|e| format!("Could not save the key in the system keychain: {e}")),
        None => match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        },
    }
}

/// Models that accept server-side refusal fallbacks (`fallbacks: "default"`).
pub(crate) fn supports_fallbacks(model: &str) -> bool {
    ["claude-opus-5-5", "claude-opus-5", "claude-fable-5-2", "claude-fable-5-1", "claude-sonnet-5-5"].contains(&model)
}

async fn cloud(r: &NluRequest, key: &str) -> Result<String, String> {
    let model = if r.cloud_model.trim().is_empty() { "claude-opus-5-5" } else { r.cloud_model.trim() };
    let mut body = json!({
        "model": model,
        "max_tokens": 2048,
        "system": SYSTEM,
        "messages": [{ "role": "user", "content": user_message(r) }],
        // Dictation is latency-sensitive: low effort keeps responses fast.
        "output_config": {
            "effort": "low",
            "format": { "type": "json_schema", "schema": actions_schema() }
        }
    });
    let mut req = http()
        .post("https://api.anthropic.com/v1/messages")
        .timeout(Duration::from_secs(25))
        .header("x-api-key", key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json");
    if supports_fallbacks(model) {
        body["fallbacks"] = json!("default");
        req = req.header("anthropic-beta", "server-side-fallback-2026-07-01");
    }
    let resp = req.body(body.to_string()).send().await.map_err(|e| format!("Cloud request failed: {e}"))?;
    let status = resp.status();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        let msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v["error"]["message"].as_str().map(String::from))
            .unwrap_or_else(|| text.chars().take(200).collect());
        return Err(format!("Cloud error (HTTP {status}): {msg}"));
    }
    let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    if v["stop_reason"] == "refusal" {
        return Err("The cloud model declined this request.".into());
    }
    let out: String = v["content"]
        .as_array()
        .map(|blocks| blocks.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect())
        .unwrap_or_default();
    if out.trim().is_empty() {
        return Err("The cloud model returned no answer.".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_thinking() {
        assert_eq!(strip_think("<think>\n\n</think>\n{\"actions\":[]}"), "{\"actions\":[]}");
        assert_eq!(strip_think(" {\"actions\":[]} "), "{\"actions\":[]}");
    }

    #[test]
    fn schema_is_closed() {
        let s = actions_schema();
        assert_eq!(s["additionalProperties"], false);
        assert_eq!(s["properties"]["actions"]["items"]["additionalProperties"], false);
    }
}

#[cfg(test)]
mod bench {
    use super::*;
    /// Writes a realistic local-model request body for timing with llama-server by hand.
    #[test]
    #[ignore]
    fn dump_request() {
        let commands = (0..51)
            .map(|i| NluCommand { id: format!("format.command{i}"), label: format!("Command number {i}"), examples: vec![format!("make it style {i}"), format!("apply style {i}")], takes_target: i % 2 == 0 })
            .collect();
        let r = NluRequest {
            transcript: "please send a copy to the marketing team before the meeting".into(),
            context_before: "The quarterly report is due on Friday afternoon.".into(),
            selection: String::new(),
            rules_draft: " Please send a copy to the marketing team before the meeting".into(),
            mode: "smart".into(),
            language: "en".into(),
            commands,
            local_model: "qwen3-1.7b".into(),
            use_cloud: false,
            cloud_model: String::new(),
            warm_up: false,
        };
        let body = json!({
            "messages": [ { "role": "system", "content": SYSTEM }, { "role": "user", "content": user_message(&r) } ],
            "temperature": 0.1, "max_tokens": 600,
            "response_format": { "type": "json_schema", "json_schema": { "name": "actions", "schema": actions_schema() } },
            "chat_template_kwargs": { "enable_thinking": false }
        });
        std::fs::write(std::env::var("NLU_BODY").unwrap(), body.to_string()).unwrap();
    }
}
