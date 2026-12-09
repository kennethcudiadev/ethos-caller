import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isSea } from "node:sea";

function edgeFromRegistry() {
  const keys = [
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe",
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe",
  ];
  for (const key of keys) {
    const result = spawnSync("reg.exe", ["query", key, "/ve"], { encoding: "utf8", windowsHide: true });
    const match = /REG_SZ\s+(.+)/i.exec(result.stdout || "");
    const value = match ? match[1].trim().replace(/^"|"$/g, "") : "";
    if (value && fs.existsSync(value)) return value;
  }
  return "";
}

export function projectRoot() {
  if (process.env.ETHOS_ROOT) return process.env.ETHOS_ROOT;
  if (isSea()) return path.dirname(process.execPath);
  return fileURLToPath(new URL("..", import.meta.url));
}

function appDataDir() {
  const base = process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local");
  return path.join(base, "Frogvoice");
}

function desktopProfile() {
  if (!isSea() && !process.env.ETHOS_ROOT) return path.join(projectRoot(), ".local", "desktop-profile");
  const target = path.join(appDataDir(), "desktop-profile");
  if (!fs.existsSync(target)) {
    const beside = path.join(path.dirname(process.execPath), ".local", "desktop-profile");
    try {
      if (fs.existsSync(beside)) fs.cpSync(beside, target, { recursive: true });
      else fs.mkdirSync(target, { recursive: true });
    } catch {
      fs.mkdirSync(target, { recursive: true });
    }
  }
  return target;
}

function edgePath() {
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
  const candidates = roots.map((root) => path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
  return candidates.find((candidate) => fs.existsSync(candidate)) || edgeFromRegistry();
}

async function helperIsUp() {
  try {
    const response = await fetch("http://127.0.0.1:8765/desktop");
    if (!response.ok) return false;
    const page = await response.text();
    if (!page.includes("/app/background.js")) return false;
    if (!page.includes("<title>Speaking Frog</title>")) {
      // An older Ethos Caller helper still holds the port. Stop it so this version's helper can start.
      stopPortOwner();
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function stopPortOwner() {
  const out = spawnSync("netstat.exe", ["-ano", "-p", "TCP"], { encoding: "utf8", windowsHide: true }).stdout || "";
  const match = /127\.0\.0\.1:8765\s+0\.0\.0\.0:0\s+\S+\s+(\d+)/.exec(out);
  if (!match || Number(match[1]) === process.pid) return;
  spawnSync("taskkill", ["/PID", match[1], "/T", "/F"], { windowsHide: true, stdio: "ignore" });
}

async function stopRecordedHelper() {
  const pidFile = path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Local"), "Frogvoice", "helper.pid");
  let pid = "";
  try { pid = (await fs.promises.readFile(pidFile, "utf8")).trim(); } catch { return; }
  if (!/^\d+$/.test(pid)) return;
  if (Number(pid) === process.pid) return;
  await new Promise((resolve) => {
    const killer = spawn("taskkill", ["/PID", pid, "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.on("exit", () => resolve());
  });
}

async function waitForHelper() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (await helperIsUp()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  let detail = "";
  try {
    detail = fs.readFileSync(path.join(appDataDir(), "startup.log"), "utf8").trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" ");
  } catch { detail = ""; }
  if (detail.length > 240 || /token|bearer|eyJ/i.test(detail)) detail = "";
  throw new Error(detail ? `The desktop helper did not start. ${detail}` : "The desktop helper did not start.");
}

function stopSplash() {
  const pidFile = path.join(appDataDir(), "splash.pid");
  for (let attempt = 0; attempt < 8; attempt += 1) {
    let pid = "";
    try { pid = fs.readFileSync(pidFile, "utf8").trim(); } catch { pid = ""; }
    if (/^\d+$/.test(pid)) {
      spawnSync("taskkill", ["/PID", pid, "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      fs.rmSync(pidFile, { force: true });
      return;
    }
    if (attempt < 7) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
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

export async function startDesktop() {
  const root = projectRoot();
  if (!(await helperIsUp())) {
    await stopRecordedHelper();
    await new Promise((resolve) => setTimeout(resolve, 500));
    fs.mkdirSync(appDataDir(), { recursive: true });
    const logPath = path.join(appDataDir(), "startup.log");
    fs.writeFileSync(logPath, "");
    const logFd = fs.openSync(logPath, "a");
    const child = isSea()
      ? spawn(process.execPath, [], {
        cwd: root,
        env: { ...process.env, ETHOS_HELPER: "1", ETHOS_ROOT: root },
        detached: true,
        stdio: ["ignore", logFd, logFd],
        windowsHide: true,
      })
      : spawn(process.execPath, ["helper/server.js"], {
        cwd: root,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    child.unref();
    fs.closeSync(logFd);
    await waitForHelper();
  }
  const edge = edgePath();
  if (!edge) throw new Error("Microsoft Edge is required to open the Speaking Frog window.");
  const profile = desktopProfile();
  const window = spawn(edge, [
    "--app=http://127.0.0.1:8765/desktop",
    `--user-data-dir=${profile}`,
    "--window-size=1000,760",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
  ], {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  window.unref();
  const { holdTaskbarIcon } = await import(pathToFileURL(path.join(root, "helper", "server.js")).href);
  holdTaskbarIcon();
}

async function runEmbeddedHelper() {
  const root = projectRoot();
  process.chdir(root);
  const { runHelper } = await import(pathToFileURL(path.join(root, "helper", "server.js")).href);
  try {
    await runHelper({ resetPairing: false, announce: false });
  } catch (error) {
    if (error?.code === "EADDRINUSE") throw new Error("Speaking Frog is still open in the background. Close it, then open it again.");
    throw error;
  }
}

// boot.cjs loads this file with require(), which cannot load a module that uses top-level await.
export async function run() {
  if (process.env.ETHOS_HELPER === "1") {
    await runEmbeddedHelper();
  } else if (isSea()) {
    try {
      await startDesktop();
    } catch (error) {
      stopSplash();
      tellUser(error?.message);
      process.exit(1);
    }
  }
}
