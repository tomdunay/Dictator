//! Model manager (PLAN.md § 7.4): catalog, hardware tiering, verified downloads, deletion.
//!
//! Every file is pinned to a SHA-256 digest; a download that does not match is deleted.
//! Downloads only start when the user clicks Download in Options → Dictation.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Asr,
    Nlu,
}

pub struct ModelDef {
    pub id: &'static str,
    /// Speech models: 1 quickest … 3 most accurate (picks the quick draft model).
    pub rank: u8,
    pub kind: Kind,
    pub label: &'static str,
    pub file: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    pub size: u64,
    pub description: &'static str,
}

pub const MODELS: &[ModelDef] = &[
    ModelDef {
        id: "whisper-base.en",
        rank: 1,
        kind: Kind::Asr,
        label: "Whisper Base (English)",
        file: "ggml-base.en.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin",
        sha256: "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
        size: 147_964_211,
        description: "Fast on any computer. English only.",
    },
    ModelDef {
        id: "whisper-small.en-q5",
        rank: 2,
        kind: Kind::Asr,
        label: "Whisper Small (English, compact)",
        file: "ggml-small.en-q5_1.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en-q5_1.bin",
        sha256: "bfdff4894dcb76bbf647d56263ea2a96645423f1669176f4844a1bf8e478ad30",
        size: 190_098_681,
        description: "Accurate and quick to correct on laptops. English only.",
    },
    ModelDef {
        id: "whisper-small",
        rank: 2,
        kind: Kind::Asr,
        label: "Whisper Small (multilingual)",
        file: "ggml-small.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
        sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
        size: 487_601_967,
        description: "More accurate; 99 languages.",
    },
    ModelDef {
        id: "whisper-large-v3-turbo",
        rank: 3,
        kind: Kind::Asr,
        label: "Whisper Large v3 Turbo",
        file: "ggml-large-v3-turbo-q5_0.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
        sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        size: 574_041_195,
        description: "Best accuracy, but corrections lag without a graphics card (GPU).",
    },
    ModelDef {
        id: "qwen3-1.7b",
        rank: 0,
        kind: Kind::Nlu,
        label: "Qwen3 1.7B",
        file: "Qwen3-1.7B-Q8_0.gguf",
        url: "https://huggingface.co/Qwen/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q8_0.gguf",
        sha256: "061b54daade076b5d3362dac252678d17da8c68f07560be70818cace6590cb1a",
        size: 1_834_426_016,
        description: "Understands corrections and commands. Good on 8 GB RAM.",
    },
    ModelDef {
        id: "qwen3-4b",
        rank: 0,
        kind: Kind::Nlu,
        label: "Qwen3 4B",
        file: "Qwen3-4B-Q4_K_M.gguf",
        url: "https://huggingface.co/Qwen/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf",
        sha256: "7485fe6f11af29433bc51cab58009521f205840f5b4ae3a32fa7f92e8534fdf5",
        size: 2_497_280_256,
        description: "Smartest local option. Wants 16 GB RAM.",
    },
];

/// llama.cpp's prebuilt server (MIT) runs the understanding model as a local sidecar.
/// Pinned to one release; each archive is verified against GitHub's published digest.
pub struct RuntimeDef {
    pub url: &'static str,
    pub sha256: &'static str,
    pub size: u64,
}

pub const LLAMA_BUILD: &str = "b13171";

pub fn runtime_def() -> Option<RuntimeDef> {
    let (os, arch) = (std::env::consts::OS, std::env::consts::ARCH);
    let d = |url, sha256, size| Some(RuntimeDef { url, sha256, size });
    match (os, arch) {
        ("windows", "x86_64") => d(
            "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-cpu-x64.zip",
            "5d91f747a77f5418ba825ec7f6b7a51c31fdbada720a51ad6ba3c3982525fbef",
            25_741_203,
        ),
        ("windows", "aarch64") => d(
            "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-cpu-arm64.zip",
            "ce9979d10ef19cda45ffcec16fe32ccb390ab25b3316ddf2ccf4246cbbd12c98",
            13_681_975,
        ),
        ("macos", "aarch64") => d(
            "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-macos-arm64.tar.gz",
            "2aabc6be47f7287c30c734c6af2118a765b8e1db17bde84af3a34c134561d84b",
            17_281_988,
        ),
        ("macos", "x86_64") => d(
            "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-macos-x64.tar.gz",
            "bae9cd399cb4d676a85c736edbc7c0ef4e186a5be615efd0b8d17bdaaff04b86",
            12_864_698,
        ),
        ("linux", "x86_64") => d(
            "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-ubuntu-x64.tar.gz",
            "9dfd06783e12d2d03db426fa77497f380acea847b8b3ce1c24b9d6b11b401e9b",
            23_947_989,
        ),
        ("linux", "aarch64") => d(
            "https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-ubuntu-arm64.tar.gz",
            "3e4742f96a224d3e28f5eddb9e35dbe69927e63f9abde50fd42231038c4e237d",
            19_460_825,
        ),
        _ => None,
    }
}

pub fn find(id: &str) -> Option<&'static ModelDef> {
    MODELS.iter().find(|m| m.id == id)
}

pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

pub fn models_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = data_dir(app)?.join("models");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

pub fn runtime_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("runtime").join(format!("llama-{LLAMA_BUILD}")))
}

pub fn model_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    let m = find(id).ok_or_else(|| format!("Unknown model '{id}'"))?;
    Ok(models_dir(app)?.join(m.file))
}

fn server_exe_name() -> &'static str {
    if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    }
}

/// Locate llama-server inside the extracted runtime (archives nest it differently per platform).
pub fn llama_server_path(app: &AppHandle) -> Option<PathBuf> {
    fn walk(dir: &Path, name: &str, depth: u32) -> Option<PathBuf> {
        let entries = std::fs::read_dir(dir).ok()?;
        let mut subdirs = Vec::new();
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                subdirs.push(p);
            } else if p.file_name().and_then(|n| n.to_str()) == Some(name) {
                return Some(p);
            }
        }
        if depth == 0 {
            return None;
        }
        subdirs.into_iter().find_map(|d| walk(&d, name, depth - 1))
    }
    walk(&runtime_dir(app).ok()?, server_exe_name(), 3)
}

pub fn is_downloaded(app: &AppHandle, m: &ModelDef) -> bool {
    let Ok(p) = models_dir(app).map(|d| d.join(m.file)) else { return false };
    let file_ok = std::fs::metadata(&p).map(|md| md.len() == m.size).unwrap_or(false);
    file_ok && (m.kind == Kind::Asr || llama_server_path(app).is_some())
}

#[derive(Serialize, Clone)]
pub struct HardwareInfo {
    pub cpu: String,
    pub cores: usize,
    pub ram_gb: f64,
    pub gpu: String,
    pub tier: String,
}

pub fn hardware() -> HardwareInfo {
    let mut sys = match sysinfo::System::new() {
        Ok(s) => s,
        Err(_) => return HardwareInfo { cpu: "Unknown CPU".into(), cores: 4, ram_gb: 8.0, gpu: "CPU only".into(), tier: "Standard".into() },
    };
    sys.refresh_memory();
    sys.refresh_cpu_all();
    let cpu = sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default();
    let cores = sysinfo::System::physical_core_count()
        .ok()
        .unwrap_or_else(|| std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4));
    let ram_gb = sys.total_memory() as f64 / 1_073_741_824.0;
    let gpu = if cfg!(feature = "cuda") {
        "NVIDIA CUDA"
    } else if cfg!(feature = "metal") || (cfg!(target_os = "macos") && cfg!(target_arch = "aarch64")) {
        "Apple Silicon (Metal)"
    } else if cfg!(feature = "vulkan") {
        "Vulkan GPU"
    } else {
        "CPU only"
    };
    let tier = if ram_gb >= 15.0 && cores >= 8 {
        "High"
    } else if ram_gb >= 7.0 {
        "Standard"
    } else {
        "Light"
    };
    HardwareInfo { cpu: if cpu.is_empty() { "Unknown CPU".into() } else { cpu }, cores, ram_gb, gpu: gpu.into(), tier: tier.into() }
}

#[derive(Serialize)]
pub struct ModelInfo {
    id: &'static str,
    kind: &'static str,
    label: &'static str,
    size_mb: u64,
    downloaded: bool,
    recommended: bool,
    description: &'static str,
}

#[tauri::command]
pub fn hardware_info() -> HardwareInfo {
    hardware()
}

#[tauri::command]
pub fn models_list(app: AppHandle) -> Result<Vec<ModelInfo>, String> {
    let hw = hardware();
    let tier = hw.tier;
    let has_gpu = hw.gpu != "CPU only";
    // Measured on an 8-core laptop CPU: Turbo needs ~5 s to correct a sentence, Small (compact)
    // ~1.7 s with the same accuracy. Turbo only pays off with a GPU.
    let recommended = |id: &str| match tier.as_str() {
        "High" if has_gpu => id == "whisper-large-v3-turbo" || id == "qwen3-4b",
        "High" => id == "whisper-base.en" || id == "whisper-small.en-q5" || id == "qwen3-4b",
        "Standard" => id == "whisper-base.en" || id == "qwen3-1.7b",
        _ => id == "whisper-base.en",
    };
    Ok(MODELS
        .iter()
        .map(|m| ModelInfo {
            id: m.id,
            kind: if m.kind == Kind::Asr { "asr" } else { "nlu" },
            label: m.label,
            size_mb: m.size / 1_000_000,
            downloaded: is_downloaded(&app, m),
            recommended: recommended(m.id),
            description: m.description,
        })
        .collect())
}

#[derive(Serialize, Clone)]
struct Progress {
    id: String,
    received: u64,
    total: u64,
    done: bool,
    error: Option<String>,
}

static ACTIVE: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn emit(app: &AppHandle, p: Progress) {
    let _ = app.emit("models://progress", p);
}

#[tauri::command]
pub async fn model_download(app: AppHandle, id: String) -> Result<(), String> {
    let m = find(&id).ok_or_else(|| format!("Unknown model '{id}'"))?;
    {
        let mut g = ACTIVE.lock().unwrap();
        let set = g.get_or_insert_with(HashSet::new);
        if !set.insert(id.clone()) {
            return Err("This model is already downloading.".into());
        }
    }
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let res = download_all(&app2, m).await;
        ACTIVE.lock().unwrap().as_mut().map(|s| s.remove(m.id));
        match res {
            Ok(()) => emit(&app2, Progress { id: m.id.into(), received: m.size, total: m.size, done: true, error: None }),
            Err(e) => emit(&app2, Progress { id: m.id.into(), received: 0, total: 0, done: false, error: Some(e) }),
        }
    });
    Ok(())
}

async fn download_all(app: &AppHandle, m: &'static ModelDef) -> Result<(), String> {
    let dest = models_dir(app)?.join(m.file);
    let have = std::fs::metadata(&dest).map(|md| md.len() == m.size).unwrap_or(false);
    // Model + runtime share one progress bar.
    let runtime = if m.kind == Kind::Nlu && llama_server_path(app).is_none() { runtime_def() } else { None };
    if m.kind == Kind::Nlu && llama_server_path(app).is_none() && runtime.is_none() {
        return Err("Local understanding models are not supported on this platform yet.".into());
    }
    let total = if have { 0 } else { m.size } + runtime.as_ref().map(|r| r.size).unwrap_or(0);
    let mut offset = 0;
    if !have {
        download_verified(app, m.id, m.url, m.sha256, &dest, offset, total).await?;
        offset += m.size;
    }
    if let Some(r) = runtime {
        let dir = runtime_dir(app)?;
        let archive = data_dir(app)?.join(if r.url.ends_with(".zip") { "llama-runtime.zip" } else { "llama-runtime.tar.gz" });
        download_verified(app, m.id, r.url, r.sha256, &archive, offset, total).await?;
        let a2 = archive.clone();
        let d2 = dir.clone();
        tauri::async_runtime::spawn_blocking(move || extract(&a2, &d2))
            .await
            .map_err(|e| e.to_string())??;
        let _ = std::fs::remove_file(&archive);
        if llama_server_path(app).is_none() {
            return Err("The language runtime was downloaded but llama-server was not found in it.".into());
        }
    }
    Ok(())
}

async fn download_verified(app: &AppHandle, id: &str, url: &str, sha256: &str, dest: &Path, offset: u64, total: u64) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .user_agent(concat!("Dictator/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let mut resp = client.get(url).send().await.map_err(|e| format!("Network error: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Download failed: HTTP {}", resp.status()));
    }
    let part = dest.with_extension("part");
    let mut file = std::fs::File::create(&part).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut last_emit = std::time::Instant::now();
    loop {
        let chunk = match resp.chunk().await {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(e) => {
                drop(file);
                let _ = std::fs::remove_file(&part);
                return Err(format!("Network error: {e}"));
            }
        };
        hasher.update(&chunk);
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        received += chunk.len() as u64;
        if last_emit.elapsed().as_millis() > 150 {
            last_emit = std::time::Instant::now();
            emit(app, Progress { id: id.into(), received: offset + received, total, done: false, error: None });
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    drop(file);
    let digest: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if digest != sha256 {
        let _ = std::fs::remove_file(&part);
        return Err("The downloaded file failed its integrity check and was deleted. Please try again.".into());
    }
    std::fs::rename(&part, dest).map_err(|e| e.to_string())?;
    Ok(())
}

fn extract(archive: &Path, dir: &Path) -> Result<(), String> {
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let f = std::fs::File::open(archive).map_err(|e| e.to_string())?;
    if archive.extension().and_then(|e| e.to_str()) == Some("zip") {
        let mut z = zip::ZipArchive::new(f).map_err(|e| e.to_string())?;
        z.extract(dir).map_err(|e| e.to_string())?;
    } else {
        let gz = flate2::read::GzDecoder::new(f);
        let mut t = tar::Archive::new(gz);
        t.set_preserve_permissions(true);
        t.unpack(dir).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn model_delete(app: AppHandle, id: String) -> Result<(), String> {
    crate::nlu::shutdown_server();
    crate::dictation::forget_model();
    let p = model_path(&app, &id)?;
    if p.exists() {
        std::fs::remove_file(p).map_err(|e| e.to_string())?;
    }
    Ok(())
}
