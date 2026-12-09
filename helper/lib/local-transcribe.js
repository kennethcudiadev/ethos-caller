import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HelperError } from "./errors.js";
import { parseWav } from "./wav.js";

const whisperRoot = fileURLToPath(new URL("../../.local/whisper/", import.meta.url));
const whisperDir = path.join(whisperRoot, "bin", "Release");
const MODEL_FILE = "ggml-small.en-q5_1.bin";

export function boostQuietPcm(wav) {
  const bytes = Buffer.from(wav);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "data") {
      const samples = Math.floor(size / 2);
      let peak = 0;
      for (let index = 0; index < samples; index += 1) {
        const value = Math.abs(bytes.readInt16LE(start + index * 2));
        if (value > peak) peak = value;
      }
      if (peak < 400 || peak > 18000) return bytes;
      const gain = Math.min(6, 16000 / peak);
      if (gain < 1.4) return bytes;
      for (let index = 0; index < samples; index += 1) {
        const value = bytes.readInt16LE(start + index * 2);
        const next = Math.max(-32768, Math.min(32767, Math.round(value * gain)));
        bytes.writeInt16LE(next, start + index * 2);
      }
      return bytes;
    }
    offset = start + size + (size % 2);
  }
  return bytes;
}

export function parseWhisperTranscript(output) {
  return String(output || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\[[^\]]+\]/g, " ").replace(/\s+/g, " ").trim())
    .filter((line) => line && !/^(whisper_|system_info|main:|ggml_|whisper_print_)/.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function runWhisper(exe, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd: whisperDir, windowsHide: true });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new HelperError("transcription_timeout", "The speech model took too long.", { status: 504 }));
    }, 15000);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => {
      if (err.length < 8) err.push(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new HelperError("transcription_failed", "The speech model could not read that audio.", { status: 502 }));
        return;
      }
      resolve(Buffer.concat(out).toString("utf8"));
    });
  });
}

let queue = Promise.resolve();

export function transcribeWav(wav) {
  const run = queue.then(() => transcribeNow(wav), () => transcribeNow(wav));
  queue = run.then(() => {}, () => {});
  return run;
}

async function transcribeNow(wav) {
  const bytes = Buffer.isBuffer(wav) ? wav : Buffer.from(wav);
  let info;
  try {
    info = parseWav(bytes);
  } catch {
    throw new HelperError("invalid_audio", "The utterance audio was not a recording.", { status: 400 });
  }
  if (info.sampleRate !== 16000 || info.channels !== 1 || info.bits !== 16) {
    throw new HelperError("invalid_audio", "The utterance audio was not 16 kHz mono.", { status: 400 });
  }
  if (info.durationMs < 300 || info.durationMs > 30000) {
    throw new HelperError("invalid_audio", "The utterance audio was not a short recording.", { status: 400 });
  }
  const exe = path.join(whisperDir, "whisper-cli.exe");
  const model = path.join(whisperRoot, MODEL_FILE);
  try {
    await fs.access(exe);
    await fs.access(model);
  } catch {
    throw new HelperError("transcriber_unavailable", "The high-accuracy speech model is not installed.", { status: 503 });
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "frogvoice-hear-"));
  const wavPath = path.join(dir, "utterance.wav");
  const outBase = path.join(dir, "utterance");
  await fs.writeFile(wavPath, boostQuietPcm(bytes));
  const threads = Math.max(2, Math.min(8, os.cpus().length));
  try {
    const stdout = await runWhisper(exe, [
      "-m", model,
      "-f", wavPath,
      "-l", "en",
      "-nt",
      "-np",
      "-sns",
      "-bs", "5",
      "-bo", "5",
      "-t", String(threads),
      "-of", outBase,
      "-otxt",
    ]);
    let text = stdout;
    try {
      text = await fs.readFile(`${outBase}.txt`, "utf8");
    } catch {
      text = stdout;
    }
    text = parseWhisperTranscript(text);
    if (!text) throw new HelperError("transcription_failed", "The speech model did not return words.", { status: 502 });
    return { text, model: "small.en" };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
