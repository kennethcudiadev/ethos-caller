import http from "node:http";
import fs from "node:fs/promises";
import { isSea } from "node:sea";
import { existsSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CALLBACK_PATH, HELPER_HOST, HELPER_PORT } from "./lib/constants.js";
import { createAccountService } from "./lib/account-service.js";
import { sendCallFinished, telegramSettings, saveTelegram } from "./lib/telegram.js";
import { createFileStore, loadOrCreatePairing } from "./lib/credential-store.js";
import { HelperError } from "./lib/errors.js";
import { redactValue } from "./lib/redact.js";
import { transcribeWav } from "./lib/local-transcribe.js";
import { attachSpeechSocket } from "./lib/speech-bridge.js";
import { createWindowsTts } from "./lib/windows-tts.js";

const publicDir = fileURLToPath(new URL("./public/", import.meta.url));
const STATIC_FILES = new Map([
  ["/connect-chatgpt.html", "connect.html"],
  ["/connect-chatgpt.js", "connect.js"],
]);
const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const edgeCandidates = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];

export function openSystemBrowser(url) {
  const edge = edgeCandidates.find((candidate) => existsSync(candidate));
  const child = edge
    ? spawn(edge, ["--profile-directory=Default", "--new-window", url], { detached: true, stdio: "ignore", windowsHide: true })
    : spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

function log(level, message, extra) {
  const line = JSON.stringify({
    t: new Date().toISOString(),
    level,
    message,
    ...redactValue(extra || {}),
  });
  process.stderr.write(`${line}\n`);
}

function readCookie(header, name) {
  for (const part of String(header || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() === name) {
      return decodeURIComponent(part.slice(separator + 1).trim());
    }
  }
  return "";
}

function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HelperError("payload_too_large", "The request is too large.", { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new HelperError("invalid_json", "The request body was not valid JSON.", { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function readBytes(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HelperError("payload_too_large", "The request is too large.", { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

export async function createHelperServer(options = {}) {
  const port = options.port ?? HELPER_PORT;
  const dataDir = options.dataDir;
  if (!dataDir) throw new Error("dataDir is required");
  const store = options.store ?? createFileStore(dataDir);
  const tts = options.tts ?? createWindowsTts();
  const openBrowser = options.openBrowser ?? openSystemBrowser;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sessions = new Set();
  const audioCaptures = new Set();
  let pairing = await loadOrCreatePairing(path.join(dataDir, "pairing.hash"), {
    reset: options.resetPairing === true,
  });
  const account = createAccountService({
    store,
    fetchImpl,
    openBrowser,
    log,
    getRedirectUri: () => `http://${HELPER_HOST}:${boundPort()}${CALLBACK_PATH}`,
  });

  let boundPort = () => port;

  function sendJson(res, status, body, extra = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Length": Buffer.byteLength(payload),
      ...extra,
    });
    res.end(payload);
  }

  function authorized(req) {
    const origin = req.headers.origin || "";
    if (req.headers["x-ethos-request"] !== "1") return false;
    const header = req.headers.authorization || "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    const ownOrigin = `http://${HELPER_HOST}:${boundPort()}`;
    if ((origin === ownOrigin || origin === "" || origin === "null") && token) {
      return pairing.verify(token);
    }
    if (origin && origin !== `http://${HELPER_HOST}:${boundPort()}`) return false;
    return sessions.has(readCookie(req.headers.cookie, "ethos_session"));
  }

  function localRequest(req) {
    const address = req.socket.remoteAddress;
    if (address !== "127.0.0.1" && address !== "::ffff:127.0.0.1") return false;
    return req.headers.host === `${HELPER_HOST}:${boundPort()}`;
  }

  async function sendStatic(res, fileName, sessionCookie) {
    const filePath = path.join(publicDir, fileName);
    const body = await fs.readFile(filePath);
    const headers = {
      "Content-Type": CONTENT_TYPES[path.extname(fileName)] || "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    };
    if (sessionCookie) {
      headers["Set-Cookie"] =
        `ethos_session=${encodeURIComponent(sessionCookie)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`;
    }
    res.writeHead(200, headers);
    res.end(body);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!localRequest(req)) {
        sendJson(res, 403, { error: { code: "forbidden", message: "The helper only accepts loopback requests." } });
        return;
      }
      const url = new URL(req.url || "/", `http://${HELPER_HOST}:${boundPort()}`);
      if (req.method === "GET" && url.pathname === "/default-prompt.txt") {
        const bundled = fileURLToPath(new URL("../default-prompt.txt", import.meta.url));
        const external = isSea() ? path.join(path.dirname(process.execPath), "default-prompt.txt") : bundled;
        await sendFile(res, existsSync(external) ? external : bundled, "text/plain; charset=utf-8");
        return;
      }
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/desktop" || url.pathname === "/desktop/")) {
        await sendDesktop(res);
        return;
      }
      if (req.method === "GET" && url.pathname === "/favicon.ico") {
        await sendAppFile(res, "icons/icon.ico");
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/app/")) {
        await sendAppFile(res, url.pathname.slice("/app/".length));
        return;
      }
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          service: "frogvoice-helper",
          bind: HELPER_HOST,
          port: boundPort(),
          phase: 0,
        });
        return;
      }
      if (req.method === "GET" && STATIC_FILES.has(url.pathname)) {
        let cookie = readCookie(req.headers.cookie, "ethos_session");
        if (!sessions.has(cookie)) {
          cookie = crypto.randomBytes(32).toString("base64url");
          sessions.add(cookie);
          if (sessions.size > 20) sessions.clear();
          sessions.add(cookie);
        }
        await sendStatic(res, STATIC_FILES.get(url.pathname), url.pathname.endsWith(".html") ? cookie : "");
        return;
      }
      if (req.method === "GET" && url.pathname === CALLBACK_PATH) {
        await sendCallback(url, res);
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/pair") {
        const ownOrigin = `http://${HELPER_HOST}:${boundPort()}`;
        const origin = req.headers.origin || "";
        if ((origin && origin !== ownOrigin) || req.headers["x-ethos-request"] !== "1") {
          sendJson(res, 403, { error: { code: "forbidden", message: "Only Speaking Frog can pair." } });
          return;
        }
        pairing = await loadOrCreatePairing(path.join(dataDir, "pairing.hash"), { reset: true });
        sendJson(res, 200, { token: pairing.token });
        return;
      }
      if (!authorized(req)) {
        sendJson(res, 401, {
          error: { code: "unauthorized", message: "The helper is not paired. Open Speaking Frog again." },
        });
        return;
      }
      if (url.pathname === "/api/settings/telegram" && req.method === "GET") {
        sendJson(res, 200, await telegramSettings(dataDir));
        return;
      }
      if (url.pathname === "/api/settings/telegram" && req.method === "POST") {
        sendJson(res, 200, await saveTelegram(dataDir, await readBody(req, 4096)));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/notifications/call-finished") {
        sendJson(res, 200, await sendCallFinished({ dataDir, fetchImpl }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/audio/system") {
        const exe = fileURLToPath(new URL("../native-host/SystemAudio.exe", import.meta.url));
        const capture = spawn(exe, [], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
        audioCaptures.add(capture);
        res.once("close", () => capture.kill());
        capture.once("error", () => {
          if (!res.destroyed) sendJson(res, 503, { error: { message: "Windows system audio could not start." } });
        });
        capture.stdout.once("readable", () => {
          if (!capture.stdout.readableLength || res.destroyed) return;
          res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
          capture.stdout.pipe(res);
        });
        capture.once("close", () => {
          audioCaptures.delete(capture);
          if (!res.destroyed && !res.headersSent && !res.writableEnded) {
            sendJson(res, 503, { error: { message: "Windows could not capture its default playback device. Check your Windows sound output and retry." } });
          }
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/status") {
        sendJson(res, 200, await account.getStatus());
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/auth/start") {
        const body = await readBody(req);
        const intent = ["register", "reconnect", "enable-plan"].includes(body.intent) ? body.intent : "register";
        sendJson(res, 200, await account.beginSignIn({ intent, fresh: body.fresh === true }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/auth/disconnect") {
        sendJson(res, 200, await account.disconnect());
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/models") {
        sendJson(res, 200, await account.listModels());
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/responses/cancel") {
        account.cancelActive();
        sendJson(res, 200, { cancelled: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/responses/stream") {
        await sendStream(req, res);
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/tts/voices") {
        const started = Date.now();
        const voices = await tts.listVoices();
        sendJson(res, 200, { voices, totalMs: Date.now() - started });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/transcribe") {
        const wav = await readBytes(req);
        const result = await transcribeWav(wav);
        sendJson(res, 200, { text: result.text });
        return;
      }
      if (req.method === "POST" && url.pathname === "/api/tts") {
        const body = await readBody(req);
        const started = Date.now();
        const audio = await tts.speak({
          text: body.text,
          speed: body.speed,
          voice: typeof body.voice === "string" ? body.voice : "",
          volume: body.volume,
        });
        res.writeHead(200, {
          "Content-Type": "audio/wav",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "X-Synth-Ms": String(audio.elapsedMs),
          "X-Total-Ms": String(Date.now() - started),
          "X-Voice": encodeURIComponent(audio.voice || ""),
        });
        res.end(audio.wav);
        return;
      }
      sendJson(res, 404, { error: { code: "not_found", message: "That helper route does not exist." } });
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const helperError = error instanceof HelperError
        ? error
        : new HelperError("internal_error", "The local helper hit an unexpected error.", { status: 500 });
      if (!(error instanceof HelperError)) log("error", "unhandled", { name: error?.name || "Error" });
      sendJson(res, helperError.status, {
        error: {
          code: helperError.code,
          message: helperError.message,
          details: helperError.details || null,
        },
      });
    }
  });

  async function sendCallback(url, res) {
    try {
      const result = await account.handleCallback({
        state: url.searchParams.get("state"),
        code: url.searchParams.get("code"),
        error: url.searchParams.get("error"),
        client_id: url.searchParams.get("client_id"),
      });
      const message = result.planUsageGranted
        ? "ChatGPT sign-in completed and plan usage is enabled. You can close this window."
        : "Signed in, but ChatGPT plan usage was not granted. Response generation stays off until you enable it.";
      sendHtml(res, 200, "ChatGPT connected", message);
    } catch (error) {
      const message = error instanceof HelperError ? error.message : "ChatGPT sign-in did not complete.";
      sendHtml(res, 400, "ChatGPT sign-in", message);
    }
  }

  async function sendStream(req, res) {
    const body = await readBody(req);
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });
    let started = false;
    const writeEvent = (event) => {
      if (!started) {
        started = true;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          Connection: "keep-alive",
        });
      }
      const payload = {
        type: event.type,
        text: event.text,
        code: event.code,
        message: event.message,
        elapsedMs: event.elapsedMs,
        firstDeltaMs: event.firstDeltaMs,
        details: event.details || null,
      };
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    try {
      await account.streamResponse({
        model: body.model,
        input: body.input,
        instructions: body.instructions,
        reasoningEffort: body.reasoningEffort,
        lane: body.lane === "briefing" ? "briefing" : "answer",
        signal: abort.signal,
        onEvent: writeEvent,
      });
      if (!started) {
        sendJson(res, 502, {
          error: { code: "empty_stream", message: "ChatGPT did not return a stream." },
        });
        return;
      }
      res.end();
    } catch (error) {
      if (started) {
        res.end();
        return;
      }
      throw error;
    }
  }

  server.on("upgrade", (req, socket) => {
    const host = req.headers.host || "";
    let pathname = "/";
    try { pathname = new URL(req.url || "/", `http://${host}`).pathname; } catch { pathname = "/"; }
    if (!host.startsWith(`${HELPER_HOST}:`) || pathname !== "/desktop/speech") {
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"] || "";
    const accept = crypto.createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    attachSpeechSocket(socket);
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(port, HELPER_HOST, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const address = server.address();
  boundPort = () => address.port;
  if (options.recordPid) {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, "helper.pid"), String(process.pid));
  }

  return {
    server,
    port: address.port,
    address: address.address,
    baseUrl: `http://${HELPER_HOST}:${address.port}`,
    pairingToken: pairing.token,
    async close() {
      for (const capture of audioCaptures) capture.kill();
      await tts.stop();
      account.cancelActive();
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      if (options.recordPid) await fs.rm(path.join(dataDir, "helper.pid"), { force: true });
    },
  };
}

const appRoot = fileURLToPath(new URL("../app/", import.meta.url));

async function sendFile(res, filePath, contentType) {
  const body = await fs.readFile(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

async function sendAppFile(res, relative) {
  const filePath = path.resolve(appRoot, relative);
  const outside = path.relative(appRoot, filePath);
  if (!relative || outside.startsWith("..") || path.isAbsolute(outside)) {
    sendJson(res, 404, { error: { code: "not_found", message: "That file does not exist." } });
    return;
  }
  const types = { ".ico": "image/x-icon", ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };
  try {
    await sendFile(res, filePath, types[path.extname(filePath)] || "application/octet-stream");
  } catch (error) {
    if (error?.code === "ENOENT") {
      sendJson(res, 404, { error: { code: "not_found", message: "That file does not exist." } });
      return;
    }
    throw error;
  }
}

async function sendDesktop(res) {
  const source = path.join(appRoot, "pages", "sidepanel.html");
  const html = (await fs.readFile(source, "utf8"))
    .replace("../styles/sidepanel.css", "/app/styles/sidepanel.css")
    .replaceAll("../icons/", "/app/icons/")
    .replace(
      '<script type="module" src="../sidepanel/main.js"></script>',
      '<script type="module" src="/app/background.js"></script><script type="module" src="/app/scripts/offscreen.js"></script><script type="module" src="/app/sidepanel/main.js"></script>',
    );
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' ws://127.0.0.1:8765; img-src 'self' data:; media-src 'self' blob:; worker-src 'self' blob:",
  });
  res.end(html);
}

function sendHtml(res, status, title, message) {
  const body = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(body);
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

export function holdTaskbarIcon() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const png = path.join(root, "app", "icons", "icon-256.png");
  const script = path.join(root, "desktop", "window-icon.ps1");
  if (!existsSync(png) || !existsSync(script)) return;
  const child = spawn("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy", "Bypass",
    "-WindowStyle", "Hidden",
    "-File", script,
    "-Png", png,
  ], { windowsHide: true, stdio: "ignore", detached: true });
  child.unref();
}

export async function runHelper({ resetPairing = false, announce = false } = {}) {
  const dataDir = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "Frogvoice")
    : path.join(process.env.USERPROFILE || process.cwd(), "AppData", "Local", "Frogvoice");
  const helper = await createHelperServer({
    dataDir,
    port: HELPER_PORT,
    recordPid: true,
    resetPairing,
  });
  if (announce) {
    if (helper.pairingToken) {
      process.stdout.write(`Extension pairing token (shown once): ${helper.pairingToken}\n`);
    }
    process.stdout.write(`Speaking Frog helper listening on ${helper.baseUrl}/desktop\n`);
    process.stdout.write("Loopback only. OAuth tokens stay in this process.\n");
  }
  const shutdown = async () => {
    await helper.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  holdTaskbarIcon();
  return helper;
}

if (isMainModule()) {
  try {
    await runHelper({ resetPairing: process.argv.includes("--reset-pairing"), announce: true });
  } catch (error) {
    if (error?.code === "EADDRINUSE") {
      process.stderr.write(`Port ${HELPER_PORT} is already in use. Stop the other helper before starting a new one.\n`);
    } else {
      process.stderr.write(`${error instanceof HelperError ? error.message : "The helper could not start."}\n`);
    }
    process.exit(1);
  }
}
