import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { HelperError } from "./errors.js";

const workerPath = fileURLToPath(new URL("../providers/dpapi-worker.ps1", import.meta.url));

function powershellText(buffer) {
  let bytes = buffer;
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) bytes = bytes.subarray(2);
  if (bytes.includes(0)) {
    const kept = [];
    for (const byte of bytes) if (byte !== 0) kept.push(byte);
    return Buffer.from(kept).toString("utf8");
  }
  return bytes.toString("utf8");
}

function runWorker(action, inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        workerPath,
        "-Action",
        action,
        "-InputPath",
        inputPath,
        "-OutputPath",
        outputPath,
      ],
      { windowsHide: true },
    );
    const stderr = [];
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", () => {
      reject(new HelperError("dpapi_unavailable", "Windows credential protection is unavailable."));
    });
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      const message = powershellText(Buffer.concat(stderr)).trim().slice(0, 300);
      reject(
        new HelperError(
          "dpapi_failed",
          message
            ? "Windows credential protection failed."
            : "Windows credential protection failed.",
          { details: message ? { reason: message } : undefined },
        ),
      );
    });
  });
}

async function transform(action, buffer) {
  const id = crypto.randomUUID();
  const directory = os.tmpdir();
  const inputPath = path.join(directory, `frogvoice-dpapi-${id}.in`);
  const outputPath = path.join(directory, `frogvoice-dpapi-${id}.out`);
  await fs.writeFile(inputPath, buffer.toString("base64"), "utf8");
  try {
    await runWorker(action, inputPath, outputPath);
    const encoded = (await fs.readFile(outputPath, "utf8")).trim();
    if (!/^[A-Za-z0-9+/=]+$/.test(encoded)) {
      throw new HelperError("dpapi_failed", "Windows credential protection returned an unreadable result.");
    }
    return Buffer.from(encoded, "base64");
  } finally {
    await fs.rm(inputPath, { force: true });
    await fs.rm(outputPath, { force: true });
  }
}

export function protectBuffer(buffer) {
  return transform("protect", buffer);
}

export function unprotectBuffer(buffer) {
  return transform("unprotect", buffer);
}
