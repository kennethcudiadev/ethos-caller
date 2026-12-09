import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { protectBuffer, unprotectBuffer } from "./dpapi.js";
import { HelperError } from "./errors.js";

async function readTelegram(dataDir, decrypt) {
  let encrypted;
  try {
    encrypted = await fs.readFile(path.join(dataDir, "telegram.dpapi"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  return JSON.parse((await decrypt(encrypted)).toString("utf8"));
}

export async function telegramSettings(dataDir) {
  const saved = await readTelegram(dataDir, unprotectBuffer);
  return { configured: Boolean(saved?.token), chatId: String(saved?.chatId ?? "") };
}

export async function saveTelegram(dataDir, input) {
  const chatId = typeof input?.chatId === "string" ? input.chatId.trim() : "";
  if (!/^-?[1-9]\d{0,19}$/.test(chatId)) throw new HelperError("invalid_chat", "Enter a numeric Telegram chat ID.");
  const entered = typeof input?.token === "string" ? input.token.trim() : "";
  const token = entered || (await readTelegram(dataDir, unprotectBuffer))?.token;
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new HelperError("invalid_token", "Enter the bot token from BotFather.");
  const file = path.join(dataDir, "telegram.dpapi");
  const temporary = file + "." + randomUUID();
  const encrypted = await protectBuffer(Buffer.from(JSON.stringify({ token, chatId })));
  try {
    await fs.writeFile(temporary, encrypted, { flag: "wx" });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return { configured: true, chatId };
}

export async function sendCallFinished({ dataDir, fetchImpl = fetch, decrypt = unprotectBuffer }) {
  const saved = await readTelegram(dataDir, decrypt);
  if (!saved) return { configured: false };
  const { token, chatId } = saved;
  const response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: "🐸✅ Speaking Frog call finished." }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => { throw new HelperError("telegram_unavailable", "Could not reach Telegram.", { status: 502 }); });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok !== true) {
    throw new HelperError("telegram_rejected", "Telegram could not deliver the call notification. Check the bot token and destination chat.", { status: 502 });
  }
  return { delivered: true };
}
