import fs from "node:fs";
import path from "node:path";

const desktopFiles = ["main.mjs", "window-icon.ps1", "splash.ps1"];
// whisper-cli.exe loads whisper.dll and ggml.dll; ggml picks the best ggml-cpu-*.dll and the BLAS backend at runtime.
const whisperFiles = /^(whisper-cli\.exe|whisper\.dll|ggml\.dll|ggml-base\.dll|ggml-cpu-[\w-]+\.dll|ggml-blas\.dll|libopenblas\.dll)$/i;
// icon.ico only goes into the exe header at build time.
const skipped = /\.(log|ico)$/i;

function addFile(files, root, absolute) {
  const key = path.relative(root, absolute).split(path.sep).join("/");
  files.push({ key, absolute });
}

function walk(files, root, dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(files, root, absolute);
    else if (!skipped.test(entry.name)) addFile(files, root, absolute);
  }
}

export function runtimeFiles(root) {
  const files = [];
  addFile(files, root, path.join(root, "default-prompt.txt"));
  walk(files, root, path.join(root, "helper"));
  walk(files, root, path.join(root, "app"));
  for (const name of desktopFiles) {
    const absolute = path.join(root, "desktop", name);
    if (!fs.existsSync(absolute)) throw new Error(`Missing desktop/${name}`);
    addFile(files, root, absolute);
  }
  const host = path.join(root, "native-host", "FrogvoiceSpeechHost.exe");
  if (!fs.existsSync(host)) throw new Error("Missing native-host/FrogvoiceSpeechHost.exe");
  addFile(files, root, host);
  addFile(files, root, path.join(root, "native-host", "SystemAudio.exe"));

  const release = path.join(root, ".local", "whisper", "bin", "Release");
  const model = path.join(root, ".local", "whisper", "ggml-small.en-q5_1.bin");
  const cli = path.join(release, "whisper-cli.exe");
  if (!fs.existsSync(model) || !fs.existsSync(cli)) {
    throw new Error("The speech model is missing from .local/whisper, so the exe cannot be packed.");
  }
  addFile(files, root, model);
  for (const name of fs.readdirSync(release)) {
    if (whisperFiles.test(name)) addFile(files, root, path.join(release, name));
  }
  files.sort((a, b) => a.key.localeCompare(b.key));
  return files;
}
