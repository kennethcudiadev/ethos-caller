import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sendCallFinished } from "../helper/lib/telegram.js";

test("sends only the completion message to the configured chat", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "frogvoice-telegram-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  assert.deepEqual(await sendCallFinished({ dataDir }), { configured: false });
  await fs.writeFile(path.join(dataDir, "telegram.dpapi"), "test fixture");
  const decrypt = async () => Buffer.from(JSON.stringify({ token: "test-token", chatId: "123" }));
  const fetchImpl = async (url, options) => {
    assert.equal(url, "https://api.telegram.org/bottest-token/sendMessage");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { chat_id: "123", text: "🐸✅ Speaking Frog call finished." });
    return Response.json({ ok: true });
  };
  assert.deepEqual(await sendCallFinished({ dataDir, decrypt, fetchImpl }), { delivered: true });
  await assert.rejects(sendCallFinished({ dataDir, decrypt, fetchImpl: async () => Response.json({ ok: false }, { status: 403 }) }), /could not deliver/);
});
