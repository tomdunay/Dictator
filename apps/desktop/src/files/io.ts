/** Platform file I/O: native dialogs + Rust file commands under Tauri; file input + downloads in a browser. */

export const isTauri = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export interface OpenedFile {
  name: string;
  path: string | null;
  bytes: Uint8Array;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export const OPEN_FILTERS: FileFilter[] = [
  {
    name: "All supported documents",
    extensions: ["dictx", "docx", "odt", "rtf", "doc", "html", "htm", "md", "markdown", "txt"],
  },
  { name: "Dictator Document", extensions: ["dictx"] },
  { name: "Word Document", extensions: ["docx"] },
  { name: "OpenDocument Text", extensions: ["odt"] },
  { name: "Web Page", extensions: ["html", "htm"] },
  { name: "Markdown", extensions: ["md", "markdown"] },
  { name: "Plain Text", extensions: ["txt"] },
];

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function extOf(name: string): string {
  const m = /\.([^.\\/]+)$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

export async function readPath(path: string): Promise<OpenedFile> {
  const data = await invoke<number[] | ArrayBuffer>("fs_read", { path });
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : Uint8Array.from(data);
  return { name: baseName(path), path, bytes };
}

export async function pickOpenFile(filters: FileFilter[] = OPEN_FILTERS): Promise<OpenedFile | null> {
  if (isTauri()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const path = await open({ multiple: false, directory: false, filters });
    if (!path || Array.isArray(path)) return null;
    return readPath(path);
  }
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = filters.flatMap((f) => f.extensions.map((e) => `.${e}`)).join(",");
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return resolve(null);
      resolve({ name: f.name, path: null, bytes: new Uint8Array(await f.arrayBuffer()) });
    };
    input.oncancel = () => resolve(null);
    input.click();
  });
}

/** Returns a path under Tauri, or the chosen file name in a browser (the save becomes a download). */
export async function pickSavePath(defaultName: string, filters: FileFilter[]): Promise<string | null> {
  if (isTauri()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    return save({ defaultPath: defaultName, filters });
  }
  return defaultName;
}

export async function writePath(pathOrName: string, bytes: Uint8Array, mime = "application/octet-stream"): Promise<void> {
  if (isTauri()) {
    await invoke("fs_write", { path: pathOrName, data: Array.from(bytes) });
    return;
  }
  const blob = new Blob([bytes as BlobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = baseName(pathOrName);
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function pickImage(): Promise<{ dataUrl: string; name: string } | null> {
  const f = await pickOpenFile([{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"] }]);
  if (!f) return null;
  const ext = extOf(f.name);
  const mime = ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : `image/${ext}`;
  return { dataUrl: await bytesToDataUrl(f.bytes, mime), name: f.name };
}

export function bytesToDataUrl(bytes: Uint8Array, mime: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([bytes as BlobPart], { type: mime }));
  });
}

export function dataUrlToBytes(dataUrl: string): { bytes: Uint8Array; mime: string } | null {
  const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataUrl);
  if (!m) return null;
  const mime = m[1];
  if (m[2]) {
    const bin = atob(m[3]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes, mime };
  }
  return { bytes: new TextEncoder().encode(decodeURIComponent(m[3])), mime };
}
