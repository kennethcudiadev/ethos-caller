import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { HelperError } from "./errors.js";
import { speechRateFromSpeed } from "./wav.js";

const workerPath = fileURLToPath(new URL("../providers/windows-tts-worker.ps1", import.meta.url));

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(file, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const text = await fs.readFile(file, "utf8");
      if (text.trim()) return text;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(20);
  }
  throw new HelperError("tts_timeout", "Windows speech synthesis timed out.");
}

export function createWindowsTts() {
  let child = null;
  let voices = null;
  let starting = null;
  let queue = Promise.resolve();
  let crashed = false;

  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async function start() {
    crashed = false;
    const readyPath = path.join(os.tmpdir(), `frogvoice-tts-ready-${crypto.randomUUID()}.json`);
    const stderr = [];
    const process = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        workerPath,
        "-ReadyPath",
        readyPath,
      ],
      { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] },
    );
    child = process;
    process.stderr.on("data", (chunk) => {
      if (stderr.length < 8) stderr.push(chunk);
    });
    process.on("exit", () => {
      crashed = true;
      if (child === process) {
        child = null;
        voices = null;
        starting = null;
      }
    });
    try {
      const ready = JSON.parse(await waitForFile(readyPath, 15000));
      voices = Array.isArray(ready.voices) ? ready.voices : ready.voices ? [ready.voices] : [];
    } catch (error) {
      process.kill();
      child = null;
      voices = null;
      starting = null;
      const detail = Buffer.concat(stderr).toString("utf8").trim().slice(0, 300);
      throw new HelperError(
        error.code || "tts_unavailable",
        "Windows speech synthesis did not start.",
        { details: detail ? { reason: detail } : undefined },
      );
    } finally {
      await fs.rm(readyPath, { force: true });
    }
  }

  function ensure() {
    if (voices && child) return Promise.resolve();
    if (!starting) {
      starting = start().catch((error) => {
        starting = null;
        throw error;
      });
    }
    return starting;
  }

  async function speakOnce({ text, speed, voice, volume }) {
    await ensure();
    if (!child || crashed) {
      throw new HelperError("tts_exited", "Windows speech synthesis stopped.");
    }
    const id = crypto.randomUUID();
    const directory = os.tmpdir();
    const requestPath = path.join(directory, `frogvoice-tts-${id}.json`);
    const resultPath = path.join(directory, `frogvoice-tts-${id}.result.json`);
    const wavPath = path.join(directory, `frogvoice-tts-${id}.wav`);
    const rate = speechRateFromSpeed(speed ?? 1.05);
    const boundedVolume = Math.max(0, Math.min(100, Math.round(Number(volume ?? 100))));
    if (voice && !voices.includes(voice)) {
      throw new HelperError("unknown_voice", "That Windows voice is not installed.");
    }
    const started = Date.now();
    await fs.writeFile(
      requestPath,
      JSON.stringify({
        id,
        text,
        rate,
        volume: boundedVolume,
        voice: voice || "",
        wavPath,
      }),
    );
    const worker = child;
    try {
      worker.stdin.write(Buffer.from(`SPEAK\t${requestPath}\t${resultPath}\n`, "utf16le"));
      const resultText = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new HelperError("tts_timeout", "Windows speech synthesis timed out.")),
          30000,
        );
        const onExit = () => {
          clearTimeout(timer);
          reject(new HelperError("tts_exited", "Windows speech synthesis stopped."));
        };
        worker.once("exit", onExit);
        waitForFile(resultPath, 30000).then(
          (text) => {
            clearTimeout(timer);
            worker.off("exit", onExit);
            resolve(text);
          },
          (error) => {
            clearTimeout(timer);
            worker.off("exit", onExit);
            reject(error);
          },
        );
      });
      const result = JSON.parse(resultText);
      if (!result.ok) {
        throw new HelperError("tts_failed", "Windows speech synthesis failed.", {
          details: result.error ? { reason: String(result.error).slice(0, 300) } : undefined,
        });
      }
      const wav = await fs.readFile(wavPath);
      if (wav.subarray(0, 4).toString("ascii") !== "RIFF") {
        throw new HelperError("tts_failed", "Windows speech synthesis did not return a WAV file.");
      }
      return {
        wav,
        elapsedMs: Number(result.elapsedMs) || 0,
        totalMs: Date.now() - started,
        voice: result.voice || voice || null,
      };
    } finally {
      await fs.rm(requestPath, { force: true });
      await fs.rm(resultPath, { force: true });
      await fs.rm(`${resultPath}.tmp`, { force: true });
      await fs.rm(wavPath, { force: true });
    }
  }

  return {
    listVoices() {
      return enqueue(async () => {
        await ensure();
        return voices.slice();
      });
    },
    speak(request) {
      const text = String(request.text || "").trim();
      if (!text || text.length > 2000) {
        return Promise.reject(
          new HelperError("invalid_tts_text", "Enter a sentence of at most 2000 characters."),
        );
      }
      return enqueue(async () => {
        try {
          return await speakOnce({ ...request, text });
        } catch (error) {
          if (error.code !== "tts_exited") throw error;
          return speakOnce({ ...request, text });
        }
      });
    },
    async stop() {
      const process = child;
      child = null;
      voices = null;
      starting = null;
      if (!process) return;
      try {
        process.stdin.write(Buffer.from("exit\n", "utf16le"));
      } catch {
        // The worker is already gone.
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          process.kill();
          resolve();
        }, 500);
        process.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}
