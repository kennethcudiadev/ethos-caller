import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { PLAN_SCOPE, UNSUPPORTED_RESPONSE_FIELDS } from "../helper/lib/constants.js";
import { createPkce } from "../helper/lib/pkce.js";
import { redactText, redactValue } from "../helper/lib/redact.js";
import {
  buildAuthorizeUrl,
  buildCodeExchangeBody,
  buildRefreshBody,
  buildResponsesBody,
} from "../helper/lib/responses.js";
import { createSseParser } from "../helper/lib/sse.js";
import { parseWav, speechRateFromSpeed } from "../helper/lib/wav.js";
import { verifyIdToken } from "../helper/lib/id-token.js";
import { isRememberedProfile, publicStatus, rememberConnectedProfile, upsertProfile } from "../helper/lib/profiles.js";

test("pkce challenge is the unpadded SHA-256 of the verifier", () => {
  const { verifier, challenge } = createPkce();
  assert.match(verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(challenge, crypto.createHash("sha256").update(verifier).digest("base64url"));
  assert.equal(challenge.includes("="), false);
});

test("authorize url uses the documented loopback contract", () => {
  const url = new URL(buildAuthorizeUrl({
    endpoint: "https://auth.openai.com/api/accounts/authorize",
    clientId: "dynamic_agent_client",
    redirectUri: "http://127.0.0.1:8765/auth/callback",
    hostId: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
    challenge: "challenge",
    state: "state",
    nonce: "nonce",
    agentName: "Frogvoice",
  }));
  assert.equal(url.origin, "https://auth.openai.com");
  assert.equal(url.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:8765/auth/callback");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("resource"), "https://api.openai.com/v1");
  assert.equal(url.searchParams.get("agent_name_hint"), "Frogvoice");
  assert.match(url.searchParams.get("scope"), new RegExp(PLAN_SCOPE));
  assert.equal(url.searchParams.get("code_verifier"), null);
  assert.equal(url.searchParams.get("client_secret"), null);
  assert.equal(url.toString().includes("localhost"), false);
});

test("reauthorization omits the registration hint and can request consent", () => {
  const url = new URL(buildAuthorizeUrl({
    endpoint: "https://auth.openai.com/api/accounts/authorize",
    clientId: "oaiapp_test",
    redirectUri: "http://127.0.0.1:8765/auth/callback",
    hostId: "urn:uuid:123e4567-e89b-42d3-a456-426614174000",
    challenge: "challenge",
    state: "state",
    nonce: "nonce",
    loginHint: "user@example.com",
    prompt: "consent",
  }));
  assert.equal(url.searchParams.get("client_id"), "oaiapp_test");
  assert.equal(url.searchParams.get("agent_name_hint"), null);
  assert.equal(url.searchParams.get("login_hint"), "user@example.com");
  assert.equal(url.searchParams.get("prompt"), "consent");
});

test("token requests do not send a client secret or refresh scope", () => {
  const exchange = buildCodeExchangeBody({
    clientId: "oaiapp_test",
    code: "code",
    verifier: "verifier",
    redirectUri: "http://127.0.0.1:8765/auth/callback",
  });
  assert.equal(exchange.get("grant_type"), "authorization_code");
  assert.equal(exchange.get("client_secret"), null);
  const refresh = buildRefreshBody({ clientId: "oaiapp_test", refreshToken: "refresh" });
  assert.equal(refresh.get("grant_type"), "refresh_token");
  assert.equal(refresh.get("scope"), null);
  assert.equal(refresh.get("client_secret"), null);
});

test("responses body is streaming, unstored, and omits rejected fields", () => {
  const body = buildResponsesBody({
    model: "gpt-test",
    input: "Hello",
    instructions: "Be brief.",
    reasoningEffort: "low",
  });
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.deepEqual(body.input, [{ role: "user", content: "Hello" }]);
  assert.equal(body.instructions, "Be brief.");
  assert.deepEqual(body.reasoning, { effort: "low" });
  for (const field of UNSUPPORTED_RESPONSE_FIELDS) assert.equal(Object.hasOwn(body, field), false);
  assert.throws(() => buildResponsesBody({ model: "gpt-test", input: [{ role: "system", content: "no" }] }));
  assert.throws(() => buildResponsesBody({ model: "gpt-test", input: "Hello", reasoningEffort: "high" }));
});

test("sse parser accepts crlf blocks and ignores comments", () => {
  const events = [];
  const parser = createSseParser((event) => events.push(event));
  parser.push("event: response.output_text.delta\r\ndata: {\"delta\":\"Hi\"}\r\n\r\n: keep-alive\n\n");
  parser.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "response.output_text.delta");
  assert.equal(JSON.parse(events[0].data).delta, "Hi");
});

test("status projection and logs cannot carry credentials", () => {
  const status = publicStatus({
    email: "user@example.com",
    subject: "user",
    clientId: "SECRET_CLIENT",
    accessToken: "SECRET_ACCESS",
    refreshToken: "SECRET_REFRESH",
    idToken: "SECRET_ID",
    scopes: `openid ${PLAN_SCOPE}`,
    planUsageGranted: true,
    expiresAt: 123,
  });
  const encoded = JSON.stringify(status);
  assert.equal(encoded.includes("SECRET_"), false);
  assert.equal(status.usingChatgptPlan, true);
  const saved = rememberConnectedProfile(upsertProfile({ version: 1, profiles: [] }, {
    profileId: "11111111-1111-4111-8111-111111111111",
    clientId: "app",
  }), "11111111-1111-4111-8111-111111111111");
  const kept = upsertProfile(saved, {
    profileId: "11111111-1111-4111-8111-111111111111",
    clientId: "app",
  });
  assert.equal(isRememberedProfile(kept, "11111111-1111-4111-8111-111111111111"), true);
  assert.equal(isRememberedProfile(kept, "22222222-2222-4222-8222-222222222222"), false);
  assert.equal(status.accountLabel, "user@example.com");
  const redacted = redactValue({
    access_token: "SECRET_ACCESS",
    nested: { refresh_token: "SECRET_REFRESH" },
    note: "Bearer SECRET_ACCESS",
  });
  assert.equal(JSON.stringify(redacted).includes("SECRET_ACCESS"), false);
  assert.equal(redactText("https://example.test/?code=abc&id_token_hint=zzz").includes("abc"), false);
});

test("id token verifier rejects a tampered signature", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256" };
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: "https://auth.openai.com",
    aud: "oaiapp_test",
    sub: "user",
    nonce: "nonce",
    iat: now,
    exp: now + 600,
  })).toString("base64url");
  const signature = crypto.createSign("RSA-SHA256").update(`${header}.${payload}`).sign(privateKey).toString("base64url");
  const token = `${header}.${payload}.${signature}`;
  const verified = verifyIdToken(token, { keys: [jwk], audience: "oaiapp_test", nonce: "nonce" });
  assert.equal(verified.sub, "user");
  const [headerPart, payloadPart, signaturePart] = token.split(".");
  const flipped = signaturePart[10] === "a" ? "b" : "a";
  const tampered = `${headerPart}.${payloadPart}.${signaturePart.slice(0, 10)}${flipped}${signaturePart.slice(11)}`;
  assert.throws(() => verifyIdToken(tampered, { keys: [jwk], audience: "oaiapp_test", nonce: "nonce" }));
  assert.throws(() => verifyIdToken(token, { keys: [jwk], audience: "oaiapp_test", nonce: "other" }));
});

test("wav duration is derived from the data chunk", () => {
  const samples = 16;
  const data = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  const parsed = parseWav(Buffer.concat([header, data]));
  assert.equal(parsed.sampleRate, 16000);
  assert.equal(parsed.durationMs, 1);
});

test("windows speech rate maps 1.05 to one step above normal", () => {
  assert.equal(speechRateFromSpeed(1.05), 1);
  assert.equal(speechRateFromSpeed(1), 0);
  assert.equal(speechRateFromSpeed(3), 10);
});
