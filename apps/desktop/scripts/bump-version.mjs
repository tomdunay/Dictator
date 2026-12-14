#!/usr/bin/env node
// Raises Dictator's version everywhere it is recorded, so every build gets its own number.
//   node scripts/bump-version.mjs          0.1.0 -> 0.1.1 (patch, the default)
//   node scripts/bump-version.mjs minor    0.1.4 -> 0.2.0
//   node scripts/bump-version.mjs major    0.4.2 -> 1.0.0
//   node scripts/bump-version.mjs 1.2.3    set an exact version
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = (p) => join(root, p);
const pkg = JSON.parse(readFileSync(file("package.json"), "utf8"));
const current = pkg.version;
const [major, minor, patch] = current.split(".").map(Number);
const arg = process.argv[2] ?? "patch";
const next =
  /^\d+\.\d+\.\d+$/.test(arg) ? arg
  : arg === "major" ? `${major + 1}.0.0`
  : arg === "minor" ? `${major}.${minor + 1}.0`
  : arg === "patch" ? `${major}.${minor}.${patch + 1}`
  : null;
if (!next) {
  console.error(`Unknown bump "${arg}": use patch, minor, major or an exact version like 1.2.3.`);
  process.exit(1);
}

// Replace exactly one occurrence, or fail loudly so versions never drift apart.
function replaceOnce(path, pattern, replacement) {
  const text = readFileSync(file(path), "utf8");
  const matches = text.match(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g"));
  if (!matches || matches.length !== 1) {
    console.error(`${path}: expected one version entry, found ${matches ? matches.length : 0}.`);
    process.exit(1);
  }
  writeFileSync(file(path), text.replace(pattern, replacement));
}

const v = current.replace(/\./g, "\\.");
replaceOnce("package.json", new RegExp(`("version":\\s*)"${v}"`), `$1"${next}"`);
replaceOnce("src-tauri/tauri.conf.json", new RegExp(`("version":\\s*)"${v}"`), `$1"${next}"`);
replaceOnce("src-tauri/Cargo.toml", new RegExp(`(\\[package\\][^\\[]*?\\nversion = )"${v}"`), `$1"${next}"`);
replaceOnce("src-tauri/Cargo.lock", new RegExp(`(name = "dictator"\\r?\\nversion = )"${v}"`), `$1"${next}"`);
console.log(`Dictator version ${current} -> ${next}`);
