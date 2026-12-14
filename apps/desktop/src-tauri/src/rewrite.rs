//! "Rewrite in a tone": rewrites the selected text with the local language model (llama-server)
//! or, when Cloud mode is on, with Claude. Text streams to the UI as it is generated.
//!
//! Events: `rewrite://delta` { id, text } — the next piece of the rewritten text.

use crate::nlu::{ensure_server, get_key, http, supports_fallbacks};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// The request currently allowed to run; starting a new one or cancelling bumps it.
static CURRENT: AtomicU64 = AtomicU64::new(0);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteRequest {
    id: u64,
    text: String,
    /// What the rewrite should sound like, e.g. "Executive: brief and decisive…".
    instruction: String,
    local_model: String,
    use_cloud: bool,
    cloud_model: String,
}

#[derive(Serialize, Clone)]
struct Delta {
    id: u64,
    text: String,
}

const SYSTEM: &str = "You are an expert editor inside a word processor. Rewrite the user's text in the requested style.
Rules:
- Keep the meaning and commitments. Every number, percentage, date, name and deadline in the text must appear in your rewrite, even when shortening. Do not invent details.
- Write in the same language as the text.
- Keep roughly one output paragraph per input paragraph unless the style says to shorten; separate paragraphs with one blank line.
- If the text is part of an email or letter, keep greetings and sign-offs, adapted to the style.
- Output only the rewritten text: no title, no quotes around it, no notes or explanations.";

fn user_message(r: &RewriteRequest) -> String {
    format!("Style: {}\n\nText to rewrite:\n<<<\n{}\n>>>", r.instruction.trim(), r.text.trim())
}

#[tauri::command]
pub fn rewrite_cancel() {
    CURRENT.fetch_add(1 << 32, Ordering::SeqCst);
}

#[tauri::command]
pub async fn rewrite_text(app: AppHandle, request: RewriteRequest) -> Result<String, String> {
    if request.text.trim().is_empty() {
        return Err("Select some text to rewrite first.".into());
    }
    CURRENT.store(request.id, Ordering::SeqCst);
    if request.use_cloud {
        if let Some(key) = get_key() {
            match cloud(&app, &request, &key).await {
                Ok(s) => return Ok(s),
                Err(e) if request.local_model == "none" => return Err(e),
                Err(e) => eprintln!("cloud rewrite failed, using the local model: {e}"),
            }
        } else if request.local_model == "none" {
            return Err("Cloud mode is on but no API key is saved. Add one in Dictation → Settings.".into());
        }
    }
    if request.local_model == "none" {
        return Err("Rewriting needs a language model. Download one in Dictation → Settings (Qwen3 4B gives the best results), or turn on Cloud mode.".into());
    }
    // The local model has a 4096-token window shared by instructions, input and output.
    if request.text.split_whitespace().count() > 900 {
        return Err("That selection is too long for the local model (about 900 words at most). Select less, or turn on Cloud mode.".into());
    }
    local(&app, &request).await
}

fn cancelled(id: u64) -> bool {
    CURRENT.load(Ordering::SeqCst) != id
}

/// Reads a server-sent-events body, calling `on_data` with each `data:` payload.
async fn read_sse(mut resp: reqwest::Response, id: u64, mut on_data: impl FnMut(&str) -> Result<(), String>) -> Result<(), String> {
    let mut pending = String::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("The connection was interrupted: {e}"))? {
        if cancelled(id) {
            return Err("cancelled".into());
        }
        pending.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(nl) = pending.find('\n') {
            let line: String = pending.drain(..=nl).collect();
            let line = line.trim_end();
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.trim();
                if data == "[DONE]" {
                    return Ok(());
                }
                on_data(data)?;
            }
        }
    }
    Ok(())
}

/// Removes any `<think>…</think>` block and stray wrapping the small models sometimes add.
fn tidy(s: &str) -> String {
    let s = match (s.find("<think>"), s.find("</think>")) {
        (Some(a), Some(b)) if b > a => format!("{}{}", &s[..a], &s[b + 8..]),
        _ => s.to_string(),
    };
    let s = s.trim().trim_start_matches("<<<").trim_end_matches(">>>").trim();
    s.to_string()
}

async fn local(app: &AppHandle, r: &RewriteRequest) -> Result<String, String> {
    let port = ensure_server(app, &r.local_model).await?;
    let words = r.text.split_whitespace().count();
    let body = json!({
        "messages": [ { "role": "system", "content": SYSTEM }, { "role": "user", "content": user_message(r) } ],
        "temperature": 0.4,
        "max_tokens": (words * 3 + 200).min(2500),
        "stream": true,
        "chat_template_kwargs": { "enable_thinking": false }
    });
    let resp = http()
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .timeout(Duration::from_secs(300))
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .map_err(|e| format!("Language runtime error: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let t = resp.text().await.unwrap_or_default();
        return Err(format!("The language model failed (HTTP {status}): {}", t.chars().take(200).collect::<String>()));
    }
    let mut out = String::new();
    let mut in_think = false;
    read_sse(resp, r.id, |data| {
        let v: Value = serde_json::from_str(data).map_err(|e| e.to_string())?;
        if let Some(piece) = v["choices"][0]["delta"]["content"].as_str() {
            out.push_str(piece);
            // Hide a thinking block while it streams.
            if out.contains("<think>") && !out.contains("</think>") {
                in_think = true;
                return Ok(());
            }
            if in_think {
                in_think = false;
                let _ = app.emit("rewrite://delta", Delta { id: r.id, text: tidy(&out) });
                return Ok(());
            }
            let _ = app.emit("rewrite://delta", Delta { id: r.id, text: tidy(&out) });
        }
        Ok(())
    })
    .await?;
    let out = tidy(&out);
    if out.is_empty() {
        return Err("The model returned no text. Try again, or pick a different style.".into());
    }
    Ok(out)
}

async fn cloud(app: &AppHandle, r: &RewriteRequest, key: &str) -> Result<String, String> {
    let model = if r.cloud_model.trim().is_empty() { "claude-opus-5-5" } else { r.cloud_model.trim() };
    let mut body = json!({
        "model": model,
        "max_tokens": 8000,
        "stream": true,
        "system": SYSTEM,
        "messages": [{ "role": "user", "content": user_message(r) }],
        "output_config": { "effort": "low" }
    });
    let mut req = http()
        .post("https://api.anthropic.com/v1/messages")
        .timeout(Duration::from_secs(180))
        .header("x-api-key", key)
        .header("anthropic-version", "2023-06-01")
        .header("content-type", "application/json");
    if supports_fallbacks(model) {
        body["fallbacks"] = json!("default");
        req = req.header("anthropic-beta", "server-side-fallback-2026-07-01");
    }
    let resp = req.body(body.to_string()).send().await.map_err(|e| format!("Cloud request failed: {e}"))?;
    if !resp.status().is_success() {
        let status = resp.status();
        let t = resp.text().await.unwrap_or_default();
        let msg = serde_json::from_str::<Value>(&t)
            .ok()
            .and_then(|v| v["error"]["message"].as_str().map(String::from))
            .unwrap_or_else(|| t.chars().take(200).collect());
        return Err(format!("Cloud error (HTTP {status}): {msg}"));
    }
    let mut out = String::new();
    read_sse(resp, r.id, |data| {
        let v: Value = serde_json::from_str(data).map_err(|e| e.to_string())?;
        match v["type"].as_str() {
            Some("content_block_delta") if v["delta"]["type"] == "text_delta" => {
                out.push_str(v["delta"]["text"].as_str().unwrap_or(""));
                let _ = app.emit("rewrite://delta", Delta { id: r.id, text: out.clone() });
            }
            Some("message_delta") if v["delta"]["stop_reason"] == "refusal" => {
                return Err("The cloud model declined to rewrite this text.".into());
            }
            Some("error") => {
                return Err(format!("Cloud error: {}", v["error"]["message"].as_str().unwrap_or("unknown")));
            }
            _ => {}
        }
        Ok(())
    })
    .await?;
    let out = out.trim().to_string();
    if out.is_empty() {
        return Err("The cloud model returned no text.".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tidies_model_output() {
        assert_eq!(tidy("<think>\nhmm\n</think>\n\nHello there."), "Hello there.");
        assert_eq!(tidy("<<<\nHi.\n>>>"), "Hi.");
    }
}
