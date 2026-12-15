import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { createAccountService } from "../helper/lib/account-service.js";
import { createAssistantClient } from "../app/modules/assistant-client.js";
import {
  DISCOVERY_URL,
  MODELS_URL,
  PLAN_SCOPE,
  RESPONSES_URL,
} from "../helper/lib/constants.js";
import { createMemoryStore } from "../helper/lib/credential-store.js";
import { activeProfile } from "../helper/lib/profiles.js";

const DISCOVERY = {
  issuer: "https://auth.openai.com",
  authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
  token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
  jwks_uri: "https://auth.openai.com/.well-known/jwks.json",
  revocation_endpoint: "https://auth.openai.com/api/accounts/oauth/revoke",
};

function jsonResponse(body, status = 200, contentType = "application/json") {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": contentType },
  });
}

function createKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privateKey,
    jwk: { ...publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" },
  };
}

function signIdentity(keys, claims) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: "https://auth.openai.com",
    iat: now,
    exp: now + 600,
    ...claims,
  })).toString("base64url");
  const signature = crypto.createSign("RSA-SHA256").update(`${header}.${payload}`).sign(keys.privateKey);
  return `${header}.${payload}.${signature.toString("base64url")}`;
}

function createHarness(keys = createKeys()) {
  const calls = [];
  const opened = [];
  let tokenHandler = () => jsonResponse({
    error: "invalid_grant",
  }, 400);
  const fetchImpl = async (url, options = {}) => {
    const body = typeof options.body === "string" ? options.body : options.body?.toString?.() || "";
    calls.push({ url: String(url), body, authorization: options.headers?.Authorization || "" });
    if (url === DISCOVERY_URL) return jsonResponse(DISCOVERY);
    if (url === DISCOVERY.jwks_uri) return jsonResponse({ keys: [keys.jwk] });
    if (url === DISCOVERY.token_endpoint || url === DISCOVERY.revocation_endpoint) return tokenHandler(url, body);
    if (url === MODELS_URL) return jsonResponse({ models: [] });
    if (url === RESPONSES_URL) return tokenHandler(url, body, options);
    throw new Error(`unexpected url ${url}`);
  };
  const store = createMemoryStore("urn:uuid:123e4567-e89b-42d3-a456-426614174000");
  const service = createAccountService({
    store,
    fetchImpl,
    openBrowser: (url) => opened.push(url),
    log() {},
    getRedirectUri: () => "http://127.0.0.1:8765/auth/callback",
  });
  return {
    calls,
    opened,
    store,
    service,
    keys,
    setTokenHandler(handler) {
      tokenHandler = handler;
    },
  };
}

test("authorization code flow stores plan permission and streams with the oauth token", async () => {
  const harness = createHarness();
  const started = await harness.service.beginSignIn({ intent: "register" });
  assert.equal(started.mode, "register");
  const authorize = new URL(harness.opened[0]);
  assert.equal(authorize.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(authorize.searchParams.get("agent_name_hint"), "Speaking Frog");
  const nonce = authorize.searchParams.get("nonce");
  harness.setTokenHandler((url, body) => {
    assert.equal(body.includes("client_secret"), false);
    assert.match(body, /grant_type=authorization_code/);
    return jsonResponse({
      access_token: "SECRET_ACCESS",
      refresh_token: "SECRET_REFRESH",
      id_token: signIdentity(harness.keys, {
        aud: "oaiapp_test",
        sub: "user_123",
        email: "user@example.com",
        nonce,
      }),
      token_type: "Bearer",
      expires_in: 3600,
      scope: `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`,
    });
  });
  const result = await harness.service.handleCallback({
    state: authorize.searchParams.get("state"),
    code: "authorization-code",
    client_id: "oaiapp_test",
  });
  assert.equal(result.planUsageGranted, true);
  const status = await harness.service.getStatus();
  assert.equal(JSON.stringify(status).includes("SECRET_"), false);
  assert.equal(status.usingChatgptPlan, true);
  assert.equal(status.accountLabel, "user@example.com");

  harness.setTokenHandler((url, body, options) => {
    if (url !== RESPONSES_URL) return jsonResponse({ error: "unexpected" }, 500);
    const request = JSON.parse(body);
    assert.equal(request.store, false);
    assert.equal(request.stream, true);
    assert.equal(request.temperature, undefined);
    assert.equal(request.max_output_tokens, undefined);
    assert.equal(request.previous_response_id, undefined);
    assert.equal(options.headers.Authorization, "Bearer SECRET_ACCESS");
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"Token sharing works."}\n\n'));
        controller.enqueue(encoder.encode('data: {"type":"response.completed","response":{}}\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
  const events = [];
  const streamed = await harness.service.streamResponse({
    model: "gpt-test",
    input: "Say exactly: Token sharing works.",
    onEvent: (event) => events.push(event),
  });
  assert.equal(streamed.completed, true);
  assert.equal(events.map((event) => event.type).join(","), "delta,completed");
  assert.equal(events[0].text, "Token sharing works.");
  harness.setTokenHandler((url) => {
    assert.equal(url, DISCOVERY.revocation_endpoint);
    return jsonResponse({});
  });
  const client = createAssistantClient({
    token: "test-pairing",
    async fetchImpl(url, options) {
      assert.equal(new URL(url).pathname, "/api/auth/disconnect");
      assert.equal(options.method, "POST");
      assert.equal(options.headers.Authorization, "Bearer test-pairing");
      return jsonResponse(await harness.service.disconnect());
    },
  });
  assert.equal((await client.disconnect()).disconnected, true);
  assert.equal((await harness.service.getStatus()).signedIn, false);
});

test("plan usage stays disabled when the granted scopes omit it", async () => {
  const harness = createHarness();
  await harness.service.beginSignIn();
  const authorize = new URL(harness.opened[0]);
  harness.setTokenHandler(() => jsonResponse({
    access_token: "SECRET_ACCESS",
    refresh_token: "SECRET_REFRESH",
    id_token: signIdentity(harness.keys, {
      aud: "oaiapp_test",
      sub: "user_123",
      nonce: authorize.searchParams.get("nonce"),
    }),
    token_type: "Bearer",
    expires_in: 3600,
    scope: "openid profile email offline_access",
  }));
  const result = await harness.service.handleCallback({
    state: authorize.searchParams.get("state"),
    code: "authorization-code",
    client_id: "oaiapp_test",
  });
  assert.equal(result.planUsageGranted, false);
  const before = harness.calls.length;
  await assert.rejects(
    () => harness.service.streamResponse({ model: "gpt-test", input: "Hello", onEvent() {} }),
    (error) => error.code === "plan_usage_disabled",
  );
  assert.equal(harness.calls.slice(before).some((call) => call.url === RESPONSES_URL), false);
});

test("a failed registration keeps the issued client id and not the dynamic entrypoint", async () => {
  const harness = createHarness();
  await harness.service.beginSignIn();
  const authorize = new URL(harness.opened[0]);
  harness.setTokenHandler(() => jsonResponse({ error: "invalid_grant" }, 400));
  await assert.rejects(() => harness.service.handleCallback({
    state: authorize.searchParams.get("state"),
    code: "expired-code",
    client_id: "oaiapp_saved",
  }));
  const profile = activeProfile(await harness.store.load());
  assert.equal(profile.clientId, "oaiapp_saved");
  assert.equal(profile.accessToken, null);
  harness.opened.length = 0;
  const again = await harness.service.beginSignIn({ intent: "register" });
  assert.equal(again.mode, "reconnect");
  assert.equal(new URL(harness.opened[0]).searchParams.get("client_id"), "oaiapp_saved");
  assert.equal(new URL(harness.opened[0]).searchParams.get("agent_name_hint"), null);
});

test("usage-limit and incomplete streams are not treated as success", async () => {
  const harness = createHarness();
  await harness.store.save({
    version: 1,
    activeProfileId: "p1",
    profiles: [{
      profileId: "p1",
      clientId: "oaiapp_test",
      subject: "user_123",
      scopes: PLAN_SCOPE,
      planUsageGranted: true,
      accessToken: "SECRET_ACCESS",
      refreshToken: "SECRET_REFRESH",
      expiresAt: Date.now() + 60 * 60 * 1000,
    }],
  });
  const encoder = new TextEncoder();
  harness.setTokenHandler(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"Partial"}\n\n'));
      controller.enqueue(encoder.encode('data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}\n\n'));
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } }));
  const failed = [];
  const failure = await harness.service.streamResponse({
    model: "gpt-test",
    input: "Hello",
    onEvent: (event) => failed.push(event),
  });
  assert.equal(failure.completed, false);
  assert.equal(failed.at(-1).code, "subscription_sharing_usage_limit_exceeded");

  harness.setTokenHandler(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"type":"response.output_text.delta","delta":"Partial"}\n\n'));
      controller.close();
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } }));
  const incomplete = [];
  const ended = await harness.service.streamResponse({
    model: "gpt-test",
    input: "Hello",
    onEvent: (event) => incomplete.push(event),
  });
  assert.equal(ended.completed, false);
  assert.equal(incomplete.at(-1).type, "incomplete");
});

test("a second generation supersedes a stale stream instead of failing", async () => {
  const harness = createHarness();
  await harness.store.save({
    version: 1,
    activeProfileId: "p1",
    profiles: [{
      profileId: "p1",
      clientId: "oaiapp_test",
      subject: "user_123",
      scopes: PLAN_SCOPE,
      planUsageGranted: true,
      accessToken: "SECRET_ACCESS",
      expiresAt: Date.now() + 60 * 60 * 1000,
    }],
  });
  const controllers = [];
  harness.setTokenHandler((_url, _body, options = {}) => new Response(new ReadableStream({
    start(streamController) {
      controllers.push(streamController);
      options.signal?.addEventListener("abort", () => {
        streamController.error(new DOMException("The operation was aborted.", "AbortError"));
      });
    },
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } }));
  const waitFor = async (count) => {
    for (let attempt = 0; attempt < 50 && controllers.length < count; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(controllers.length >= count, true, "the response stream did not open");
  };
  const firstEvents = [];
  const first = harness.service.streamResponse({ model: "gpt-test", input: "Hello", onEvent: (event) => firstEvents.push(event) });
  await waitFor(1);
  const briefing = harness.service.streamResponse({ model: "gpt-test", input: "Brief", lane: "briefing", onEvent() {} });
  await waitFor(2);
  const second = harness.service.streamResponse({ model: "gpt-test", input: "Again", onEvent() {} });
  assert.equal((await first).cancelled, true);
  assert.equal(firstEvents.at(-1).type, "cancelled");
  await waitFor(3);
  const done = new TextEncoder().encode('data: {"type":"response.completed","response":{}}\n\n');
  for (const controller of controllers.slice(1)) {
    controller.enqueue(done);
    controller.close();
  }
  assert.equal((await second).completed, true);
  assert.equal((await briefing).completed, true, "an answer must not cancel the pre-call briefing");
});

test("an unusable refresh token is cleared and the client registration remains", async () => {
  const harness = createHarness();
  await harness.store.save({
    version: 1,
    activeProfileId: "p1",
    profiles: [{
      profileId: "p1",
      clientId: "oaiapp_test",
      subject: "user_123",
      scopes: PLAN_SCOPE,
      planUsageGranted: true,
      accessToken: "SECRET_ACCESS",
      refreshToken: "SECRET_REFRESH",
      expiresAt: Date.now() - 1000,
    }],
  });
  harness.setTokenHandler((url, body) => {
    assert.match(body, /grant_type=refresh_token/);
    assert.equal(body.includes("scope="), false);
    return jsonResponse({ error: "invalid_grant" }, 400);
  });
  await assert.rejects(
    () => harness.service.listModels(),
    (error) => error.code === "reauth_required",
  );
  const profile = activeProfile(await harness.store.load());
  assert.equal(profile.clientId, "oaiapp_test");
  assert.equal(profile.accessToken, null);
  assert.equal(profile.refreshToken, null);
});

test("declined consent and a mismatched state do not exchange a code", async () => {
  const harness = createHarness();
  await harness.service.beginSignIn();
  const authorize = new URL(harness.opened[0]);
  await assert.rejects(
    () => harness.service.handleCallback({ state: "wrong-state", error: "access_denied" }),
    (error) => error.code === "invalid_state",
  );
  await assert.rejects(
    () => harness.service.handleCallback({
      state: authorize.searchParams.get("state"),
      error: "access_denied",
    }),
    (error) => error.code === "access_denied",
  );
  assert.equal(harness.calls.some((call) => call.url === DISCOVERY.token_endpoint), false);
});

test("a mismatched account does not replace saved credentials", async () => {
  const harness = createHarness();
  await harness.store.save({
    version: 1,
    activeProfileId: "p1",
    profiles: [{
      profileId: "p1",
      clientId: "oaiapp_test",
      subject: "original_user",
      email: "original@example.com",
      accessToken: "OLD_ACCESS",
      refreshToken: "OLD_REFRESH",
      idToken: null,
      scopes: PLAN_SCOPE,
      planUsageGranted: true,
      expiresAt: Date.now() + 60 * 60 * 1000,
    }],
  });
  await harness.service.beginSignIn({ intent: "reconnect" });
  const authorize = new URL(harness.opened[0]);
  assert.equal(authorize.searchParams.get("client_id"), "oaiapp_test");
  harness.setTokenHandler(() => jsonResponse({
    access_token: "NEW_ACCESS",
    refresh_token: "NEW_REFRESH",
    id_token: signIdentity(harness.keys, {
      aud: "oaiapp_test",
      sub: "different_user",
      nonce: authorize.searchParams.get("nonce"),
    }),
    token_type: "Bearer",
    expires_in: 3600,
    scope: PLAN_SCOPE,
  }));
  await assert.rejects(
    () => harness.service.handleCallback({
      state: authorize.searchParams.get("state"),
      code: "authorization-code",
    }),
    (error) => error.code === "identity_mismatch",
  );
  const profile = activeProfile(await harness.store.load());
  assert.equal(profile.accessToken, "OLD_ACCESS");
  assert.equal(profile.subject, "original_user");
});
