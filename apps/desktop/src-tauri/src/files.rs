//! File access for the editor. The web view has no direct file-system access; it asks for
//! specific paths that the user picked in a native dialog (or passed on the command line).

use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::ipc::Response;

const MAX_FILE: u64 = 512 * 1024 * 1024;

#[tauri::command]
pub async fn fs_read(path: String) -> Result<Response, String> {
    let p = PathBuf::from(&path);
    let md = tokio::fs::metadata(&p).await.map_err(|e| format!("Cannot open {path}: {e}"))?;
    if !md.is_file() {
        return Err(format!("{path} is not a file"));
    }
    if md.len() > MAX_FILE {
        return Err("This file is too large to open.".into());
    }
    let bytes = tokio::fs::read(&p).await.map_err(|e| format!("Cannot read {path}: {e}"))?;
    Ok(Response::new(bytes))
}

/// Writes atomically: to a temporary file in the same folder, then renamed over the target,
/// so a crash mid-save never leaves a half-written document.
#[tauri::command]
pub async fn fs_write(path: String, data: Vec<u8>) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let dir = p.parent().filter(|d| !d.as_os_str().is_empty()).map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."));
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        use std::io::Write;
        let mut tmp = tempfile::NamedTempFile::new_in(&dir).map_err(|e| format!("Cannot save to {}: {e}", dir.display()))?;
        tmp.write_all(&data).map_err(|e| e.to_string())?;
        tmp.as_file().sync_all().map_err(|e| e.to_string())?;
        tmp.persist(&p).map_err(|e| format!("Cannot save {}: {}", p.display(), e.error))?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn soffice() -> Option<PathBuf> {
    let candidates: Vec<PathBuf> = if cfg!(windows) {
        let mut v = Vec::new();
        for base in [std::env::var("ProgramFiles").ok(), std::env::var("ProgramFiles(x86)").ok()].into_iter().flatten() {
            v.push(PathBuf::from(base).join("LibreOffice").join("program").join("soffice.exe"));
        }
        v
    } else if cfg!(target_os = "macos") {
        vec![PathBuf::from("/Applications/LibreOffice.app/Contents/MacOS/soffice")]
    } else {
        vec![PathBuf::from("/usr/bin/soffice"), PathBuf::from("/usr/bin/libreoffice"), PathBuf::from("/usr/local/bin/soffice"), PathBuf::from("/snap/bin/libreoffice")]
    };
    candidates.into_iter().find(|p| p.exists())
}

/// Converts legacy formats (.doc, .odt, .rtf, .wpd, .pages) with a locally installed LibreOffice.
#[tauri::command]
pub async fn convert_with_libreoffice(path: String, to: String) -> Result<Response, String> {
    if !matches!(to.as_str(), "docx" | "pdf" | "odt") {
        return Err("Unsupported target format".into());
    }
    let exe = soffice().ok_or("Opening this format needs LibreOffice (free). Install it from libreoffice.org and try again.")?;
    tokio::task::spawn_blocking(move || -> Result<Response, String> {
        let out = tempfile::tempdir().map_err(|e| e.to_string())?;
        // A private profile avoids clashing with a LibreOffice window the user already has open.
        let profile = out.path().join("profile");
        let profile_url = format!("file:///{}", profile.to_string_lossy().replace('\\', "/").trim_start_matches('/'));
        let mut cmd = Command::new(exe);
        cmd.arg(format!("-env:UserInstallation={profile_url}"))
            .args(["--headless", "--norestore", "--convert-to", &to, "--outdir"])
            .arg(out.path())
            .arg(&path);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let status = cmd.output().map_err(|e| format!("Could not run LibreOffice: {e}"))?;
        let stem = Path::new(&path).file_stem().ok_or("Bad file name")?.to_string_lossy().to_string();
        let produced = out.path().join(format!("{stem}.{to}"));
        if !produced.exists() {
            return Err(format!("LibreOffice could not convert this file. {}", String::from_utf8_lossy(&status.stderr).trim()));
        }
        let bytes = std::fs::read(produced).map_err(|e| e.to_string())?;
        Ok(Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A document passed on the command line (double-click / "Open with").
#[tauri::command]
pub fn startup_file() -> Option<String> {
    std::env::args().skip(1).find(|a| !a.starts_with('-') && Path::new(a).is_file())
}
