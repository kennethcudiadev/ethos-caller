import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeFiles } from "./runtime-files.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const exe = path.join(root, "Speaking Frog.exe");
const blob = path.join(root, "desktop", "sea-prep.blob");
const stagedExe = path.join(root, "desktop", "Frogvoice.build.exe");
const nativeBuild = process.allowedNodeEnvironmentFlags.has("--build-sea") || Number(process.versions.node.split(".")[0]) >= 26;

function run(command, args, shell = false) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", shell });
  if (result.status !== 0) process.exit(result.status || 1);
}

function hideConsole(file) {
  const data = fs.readFileSync(file);
  const pe = data.readUInt32LE(0x3c);
  if (data.toString("ascii", pe, pe + 4) !== "PE\0\0") throw new Error("Speaking Frog.exe is not a Windows executable.");
  const optional = pe + 24;
  const magic = data.readUInt16LE(optional);
  if (magic !== 0x20b && magic !== 0x10b) throw new Error("Speaking Frog.exe has an unknown executable header.");
  const subsystem = optional + 68;
  const current = data.readUInt16LE(subsystem);
  if (current !== 3 && current !== 2) throw new Error("Could not find the Windows subsystem field.");
  data.writeUInt16LE(2, subsystem);
  // Antivirus often holds the freshly written exe for a few seconds.
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.writeFileSync(file, data);
      return;
    } catch (error) {
      if ((error.code !== "EBUSY" && error.code !== "EPERM") || attempt >= 30) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
}

run(process.execPath, ["desktop/write-icon.js"]);

const packed = runtimeFiles(root);
const hash = crypto.createHash("sha256");
let packedBytes = 0;
const assets = {};
for (const file of packed) {
  const data = fs.readFileSync(file.absolute);
  hash.update(file.key);
  hash.update(data);
  packedBytes += data.length;
  assets[file.key] = path.relative(root, file.absolute).split(path.sep).join("/");
}
const manifestPath = path.join(root, "desktop", "ethos-manifest.json");
const manifest = { stamp: hash.digest("hex"), files: packed.map((file) => file.key) };
fs.writeFileSync(manifestPath, JSON.stringify(manifest));
assets["ethos-manifest.json"] = "desktop/ethos-manifest.json";
fs.writeFileSync(path.join(root, "desktop", "sea-config.json"), `${JSON.stringify({
  main: "desktop/boot.cjs",
  output: nativeBuild ? "desktop/Frogvoice.build.exe" : "desktop/sea-prep.blob",
  disableExperimentalSEAWarning: true,
  useCodeCache: false,
  assets,
}, null, 2)}\n`);
process.stdout.write(`Packing ${packed.length} files (${packedBytes} bytes) into the exe\n`);

if (nativeBuild) {
  run(process.execPath, ["--build-sea", "desktop/sea-config.json"]);
} else {
  run(process.execPath, ["--experimental-sea-config", "desktop/sea-config.json"]);
  fs.copyFileSync(process.execPath, stagedExe);
  const inject = `npx --yes postject "${stagedExe}" NODE_SEA_BLOB "${blob}" --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2 --overwrite`;
  run(inject, [], true);
}
const icon = path.join(root, "app", "icons", "icon.ico");
run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "desktop", "set-icon.ps1"), "-Exe", stagedExe, "-Ico", icon]);
hideConsole(stagedExe);
fs.renameSync(stagedExe, exe);
// The blob is only an intermediate copy of everything already inside the exe.
fs.rmSync(blob, { force: true });
process.stdout.write(`Built ${exe} (${Math.round(fs.statSync(exe).size / 1048576)} MB)\n`);
