const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { spawn, spawnSync } = require("node:child_process");
const { isSea, getAsset } = require("node:sea");

function localBase() {
  return process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local");
}

function appDataDir() {
  return path.join(localBase(), "Frogvoice");
}

function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    try {
      if (entry.isDirectory()) copyTree(source, target);
      else fs.copyFileSync(source, target);
    } catch { /* a file held open by a running browser is skipped */ }
  }
}

// Earlier builds were called Ethos Caller. Their sign-in, prompt, resume and devices are copied over once.
function adoptEthosData() {
  const target = appDataDir();
  const old = path.join(localBase(), "EthosCaller");
  if (fs.existsSync(target) || !fs.existsSync(old)) return;
  const skip = new Set(["runtime", "runtime.previous", "helper.pid", "splash.pid", "startup.log"]);
  fs.mkdirSync(target, { recursive: true });
  for (const entry of fs.readdirSync(old, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const source = path.join(old, entry.name);
    try {
      if (entry.isDirectory()) copyTree(source, path.join(target, entry.name));
      else fs.copyFileSync(source, path.join(target, entry.name));
    } catch { /* keep going; the app still opens */ }
  }
}

function splashPidFile() {
  return path.join(appDataDir(), "splash.pid");
}

function sleepSync(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, until - Date.now()));
  }
}

function stopSplash(waitForStart) {
  const attempts = waitForStart ? 8 : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let pid = "";
    try { pid = fs.readFileSync(splashPidFile(), "utf8").trim(); } catch { pid = ""; }
    if (/^\d+$/.test(pid)) {
      spawnSync("taskkill", ["/PID", pid, "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      fs.rmSync(splashPidFile(), { force: true });
      return;
    }
    if (attempt + 1 < attempts) sleepSync(200);
  }
}

function stopOtherCopies() {
  const pidFile = path.join(appDataDir(), "helper.pid");
  let recorded = "";
  try { recorded = fs.readFileSync(pidFile, "utf8").trim(); } catch { recorded = ""; }
  if (/^\d+$/.test(recorded) && Number(recorded) !== process.pid) {
    spawnSync("taskkill", ["/PID", recorded, "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  }
  spawnSync("taskkill", ["/F", "/T", "/IM", "Speaking Frog.exe", "/FI", `PID ne ${process.pid}`], { windowsHide: true, stdio: "ignore" });
}

function startSplash() {
  try {
    stopSplash();
    const source = isSea()
      ? Buffer.from(getAsset("desktop/splash.ps1"))
      : fs.readFileSync(path.join(__dirname, "splash.ps1"));
    const file = path.join(os.tmpdir(), "frogvoice-splash.ps1");
    fs.writeFileSync(file, source);
    const splashIcon = path.join(os.tmpdir(), "frogvoice-splash-icon.png");
    fs.writeFileSync(splashIcon, isSea() ? assetBytes("app/icons/icon-128.png") : fs.readFileSync(path.join(__dirname, "../app/icons/icon-128.png")));
    const child = spawn("powershell.exe", [
      "-NoProfile",
      "-STA",
      "-WindowStyle", "Hidden",
      "-ExecutionPolicy", "Bypass",
      "-File", file, "-IconPath", splashIcon,
    ], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
  } catch {
    // Startup continues even if the loading window cannot open.
  }
}

function tellUser(message) {
  const text = String(message || "Speaking Frog could not open.").slice(0, 500);
  try {
    fs.mkdirSync(appDataDir(), { recursive: true });
    fs.appendFileSync(path.join(appDataDir(), "startup.log"), `${new Date().toISOString()} ${text}\n`);
  } catch { /* the dialog still has to open */ }
  const safe = text.replace(/'/g, "''");
  spawnSync("powershell.exe", [
    "-NoProfile",
    "-WindowStyle", "Hidden",
    "-ExecutionPolicy", "Bypass",
    "-Command",
    `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show('${safe}', 'Speaking Frog') | Out-Null`,
  ], { windowsHide: true, stdio: "ignore" });
}

function runtimeDir() {
  return path.join(appDataDir(), "runtime");
}

function assetBytes(key) {
  const asset = getAsset(key);
  if (Buffer.isBuffer(asset) || asset instanceof Uint8Array) return asset;
  return new Uint8Array(asset);
}

function replaceRuntime(root) {
  const previous = `${root}.previous`;
  try { fs.rmSync(previous, { recursive: true, force: true }); } catch { /* the old copy is still releasing the folder */ }
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root, { recursive: true });
    return;
  }
  stopOtherCopies();
  let moved = false;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      if (fs.existsSync(root)) fs.renameSync(root, previous);
      moved = true;
      break;
    } catch {
      if (attempt === 2) stopOtherCopies();
      sleepSync(400);
    }
  }
  if (!moved) throw new Error("Speaking Frog is still open in the background. End Speaking Frog in Task Manager, then open it again.");
  fs.mkdirSync(root, { recursive: true });
}

function extractRuntime() {
  const manifest = JSON.parse(Buffer.from(assetBytes("ethos-manifest.json")).toString("utf8"));
  const root = runtimeDir();
  const stampPath = path.join(root, ".stamp");
  let current = "";
  try { current = fs.readFileSync(stampPath, "utf8").trim(); } catch { current = ""; }
  if (current === manifest.stamp && fs.existsSync(path.join(root, "helper", "server.js"))) return root;
  replaceRuntime(root);
  for (const key of manifest.files) {
    const target = path.join(root, ...key.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, assetBytes(key));
  }
  fs.writeFileSync(stampPath, `${manifest.stamp}\n`);
  fs.rmSync(`${root}.previous`, { recursive: true, force: true });
  return root;
}

async function open() {
  const sea = isSea();
  if (sea && process.env.ETHOS_HELPER !== "1") {
    try { adoptEthosData(); } catch { /* a fresh folder works too */ }
    startSplash();
  }
  try {
    const root = sea ? extractRuntime() : path.resolve(__dirname, "..");
    if (sea && process.env.ETHOS_HELPER !== "1") {
      try {
        fs.copyFileSync(path.join(root, "default-prompt.txt"), path.join(path.dirname(process.execPath), "default-prompt.txt"), fs.constants.COPYFILE_EXCL);
      } catch (error) {
        if (!["EEXIST", "EACCES", "EPERM", "EROFS"].includes(error.code)) throw error;
      }
    }
    if (sea) process.env.ETHOS_ROOT = root;
    // Inside the exe, import() only reaches built-in modules on newer Node, so load the extracted file with a disk require.
    const entry = path.join(root, "desktop", "main.mjs");
    await createRequire(entry)(entry).run();
  } catch (error) {
    stopSplash(true);
    throw error;
  }
}

open().catch((error) => {
  const message = error && error.message ? error.message : "Speaking Frog could not open.";
  stopSplash(false);
  if (isSea()) tellUser(message);
  else process.stderr.write(`${message}\n`);
  process.exit(1);
});
