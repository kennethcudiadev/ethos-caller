import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadDiscovery } from "../helper/lib/discovery.js";
import { EXPECTED_ISSUER } from "../helper/lib/constants.js";
import { protectBuffer, unprotectBuffer } from "../helper/lib/dpapi.js";
import { createFileStore } from "../helper/lib/credential-store.js";
import { createWindowsTts } from "../helper/lib/windows-tts.js";
import { parseWav } from "../helper/lib/wav.js";
import { createHelperServer } from "../helper/server.js";

test("live OpenAI discovery matches the production issuer", async (t) => {
  try {
    const discovery = await loadDiscovery(fetch);
    assert.equal(discovery.issuer, EXPECTED_ISSUER);
    assert.match(discovery.authorization_endpoint, /^https:\/\/auth\.openai\.com\//);
    assert.match(discovery.token_endpoint, /^https:\/\/auth\.openai\.com\//);
    assert.match(discovery.jwks_uri, /^https:\/\/auth\.openai\.com\//);
    assert.match(discovery.revocation_endpoint, /^https:\/\/auth\.openai\.com\//);
  } catch (error) {
    const code = error?.cause?.code || error?.code;
    if (["ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(code)) {
      t.skip(`network unavailable: ${code}`);
      return;
    }
    throw error;
  }
});

test("DPAPI round-trips credentials without storing the plaintext", async () => {
  const plaintext = Buffer.from("phase0-dpapi-probe");
  const protectedBytes = await protectBuffer(plaintext);
  assert.equal(protectedBytes.includes(plaintext), false);
  assert.equal((await unprotectBuffer(protectedBytes)).toString("utf8"), "phase0-dpapi-probe");

  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "frogvoice-store-"));
  try {
    const store = createFileStore(dataDir);
    await store.save({
      version: 1,
      activeProfileId: "p1",
      profiles: [{
        profileId: "p1",
        clientId: "oaiapp_test",
        accessToken: "SECRET_ACCESS",
        refreshToken: "SECRET_REFRESH",
      }],
    });
    const stored = await fs.readFile(path.join(dataDir, "credentials.dpapi"));
    assert.equal(stored.includes(Buffer.from("SECRET_ACCESS")), false);
    const loaded = await store.load();
    assert.equal(loaded.profiles[0].accessToken, "SECRET_ACCESS");
    assert.match(loaded.hostId, /^urn:uuid:/);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("Windows speech synthesis returns a playable WAV", { timeout: 40000 }, async () => {
  const tts = createWindowsTts();
  try {
    const voices = await tts.listVoices();
    assert.ok(voices.length > 0);
    const voice = voices.find((name) => name.includes("Zira")) || voices[0];
    const systemVoice = (await tts.speak({ text: "Default voice." })).voice;
    const cold = await tts.speak({
      text: "This is an audio routing test from Frogvoice.",
      speed: 1.05,
      voice,
      volume: 100,
    });
    const warm = await tts.speak({
      text: "This is an audio routing test from Frogvoice.",
      speed: 1.05,
      voice,
      volume: 100,
    });
    const parsed = parseWav(warm.wav);
    assert.equal(warm.voice, voice);
    assert.equal((await tts.speak({ text: "Default voice again.", voice: "" })).voice, systemVoice);
    assert.ok(parsed.durationMs > 200);
    assert.ok(warm.elapsedMs > 0);
    assert.ok(warm.elapsedMs < 10000);
    process.stdout.write(`\nwindows-tts voices=${voices.join(", ")} coldMs=${cold.totalMs} synthMs=${warm.elapsedMs} warmTotalMs=${warm.totalMs} sampleRate=${parsed.sampleRate} durationMs=${parsed.durationMs}\n`);
  } finally {
    await tts.stop();
  }
});

test("helper TTS route returns the WAV only to an authorized caller", { timeout: 40000 }, async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "frogvoice-tts-http-"));
  const helper = await createHelperServer({
    port: 0,
    dataDir,
    openBrowser() {},
  });
  try {
    const denied = await fetch(`${helper.baseUrl}/api/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Ethos-Request": "1" },
      body: JSON.stringify({ text: "This should not be spoken." }),
    });
    assert.equal(denied.status, 401);
    const page = await fetch(`${helper.baseUrl}/connect-chatgpt.html`);
    const cookie = page.headers.get("set-cookie").split(";")[0];
    const started = Date.now();
    const response = await fetch(`${helper.baseUrl}/api/tts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Ethos-Request": "1",
        Cookie: cookie,
      },
      body: JSON.stringify({
        text: "This is an audio routing test from Frogvoice.",
        speed: 1.05,
      }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /audio\/wav/);
    const wav = Buffer.from(await response.arrayBuffer());
    const parsed = parseWav(wav);
    assert.ok(parsed.durationMs > 200);
    process.stdout.write(`\nhelper-tts httpMs=${Date.now() - started} synthMs=${response.headers.get("x-synth-ms")} sampleRate=${parsed.sampleRate}\n`);
  } finally {
    await helper.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
