import crypto from "node:crypto";
import {
  APP_NAME,
  DYNAMIC_CLIENT_ID,
  MANAGE_USAGE_URL,
  MODELS_URL,
  PLAN_SCOPE,
  RESPONSES_URL,
} from "./constants.js";
import { loadDiscovery } from "./discovery.js";
import { HelperError, failureMessage } from "./errors.js";
import { loadJwks, resetJwksCache, verifyIdToken } from "./id-token.js";
import {
  isUnusableRefresh,
  refreshAllowed,
  requestForm,
  upstreamError,
} from "./oauth-http.js";
import { activeProfile, clearTokens, isRememberedProfile, publicStatus, rememberConnectedProfile, upsertProfile } from "./profiles.js";
import {
  buildAuthorizeUrl,
  buildCodeExchangeBody,
  buildRefreshBody,
  buildResponsesBody,
  buildRevokeBody,
} from "./responses.js";
import { createPkce } from "./pkce.js";
import { scopeHas, randomUrlToken, safeEqual } from "./secret.js";
import { createSseParser } from "./sse.js";

const ATTEMPT_TTL_MS = 10 * 60 * 1000;

export function createAccountService({ store, fetchImpl = fetch, openBrowser, log = () => {}, getRedirectUri }) {
  let pending = null;
  let refreshLock = Promise.resolve();
  // One open stream per lane. A new request supersedes a stale one in its lane instead of failing,
  // so a retry that races the previous attempt's teardown never sees "already being generated".
  const activeStreams = new Map();

  async function persist(state) {
    const hostId = await store.ensureHostId();
    await store.save({ ...state, hostId });
  }

  async function currentProfile() {
    return activeProfile(await store.load());
  }

  async function verifyIdentity(idToken, audience, nonce) {
    const discovery = await loadDiscovery(fetchImpl);
    const keys = await loadJwks(fetchImpl, discovery.jwks_uri);
    try {
      return verifyIdToken(idToken, { keys, audience, nonce });
    } catch (error) {
      if (error?.details?.reason !== "unknown_kid") throw error;
      resetJwksCache();
      const refreshed = await loadJwks(fetchImpl, discovery.jwks_uri);
      return verifyIdToken(idToken, { keys: refreshed, audience, nonce });
    }
  }

  function applyTokens(profile, token) {
    if (typeof token.access_token !== "string" || !token.access_token) {
      throw new HelperError("invalid_token_response", "ChatGPT did not return an access token.");
    }
    if (token.token_type && String(token.token_type).toLowerCase() !== "bearer") {
      throw new HelperError("invalid_token_response", "ChatGPT returned an unexpected token type.");
    }
    const expiresIn = Number(token.expires_in);
    const assumed = !Number.isFinite(expiresIn) || expiresIn <= 0;
    const scopes = typeof token.scope === "string" ? token.scope : profile.scopes || "";
    return {
      ...profile,
      accessToken: token.access_token,
      refreshToken:
        typeof token.refresh_token === "string" && token.refresh_token
          ? token.refresh_token
          : profile.refreshToken || null,
      scopes,
      planUsageGranted: scopeHas(scopes, PLAN_SCOPE),
      expiresAt: Date.now() + (assumed ? 3600 : expiresIn) * 1000,
      earliestRefreshAt: Object.hasOwn(token, "earliest_refresh_at")
        ? token.earliest_refresh_at
        : profile.earliestRefreshAt || null,
      expiresInAssumed: assumed,
    };
  }

  async function getStatus() {
    const state = await store.load();
    const status = publicStatus(activeProfile(state));
    status.manageUsageUrl = MANAGE_USAGE_URL;
    status.remembered = isRememberedProfile(state, status.profileId);
    return status;
  }

  async function beginSignIn({ intent = "register", fresh = false } = {}) {
    const profile = await currentProfile();
    let mode = intent;
    if (!fresh && !profile?.clientId && mode !== "register") {
      throw new HelperError("no_profile", "There is no saved ChatGPT connection to reuse.");
    }
    if (!fresh && profile?.clientId && mode === "register") mode = "reconnect";
    const registering = fresh || mode === "register";
    const discovery = await loadDiscovery(fetchImpl);
    const redirectUri = getRedirectUri();
    const { verifier, challenge } = createPkce();
    const state = randomUrlToken(32);
    const nonce = randomUrlToken(32);
    const clientId = registering ? DYNAMIC_CLIENT_ID : profile.clientId;
    pending = {
      state,
      nonce,
      verifier,
      redirectUri,
      clientId,
      registering,
      profileId: registering ? crypto.randomUUID() : profile.profileId,
      createdAt: Date.now(),
    };
    let url;
    try {
      url = buildAuthorizeUrl({
        endpoint: discovery.authorization_endpoint,
        clientId,
        redirectUri,
        hostId: await store.ensureHostId(),
        challenge,
        state,
        nonce,
        agentName: registering ? APP_NAME : undefined,
        loginHint: registering ? undefined : profile?.email || undefined,
        idTokenHint: registering ? undefined : profile?.idToken || undefined,
        prompt: fresh ? "login" : (mode === "enable-plan" ? "consent" : undefined),
      });
      log("info", "opening_chatgpt_authorization", { mode });
      await openBrowser(url);
    } catch (error) {
      pending = null;
      throw error;
    }
    return { started: true, mode };
  }

  async function handleCallback(query) {
    const attempt = pending;
    if (!attempt || Date.now() - attempt.createdAt > ATTEMPT_TTL_MS) {
      pending = null;
      throw new HelperError("invalid_state", "This sign-in attempt expired. Start again.");
    }
    const returnedState = typeof query.state === "string" ? query.state : "";
    if (returnedState.length > 512 || !safeEqual(returnedState, attempt.state)) {
      throw new HelperError(
        "invalid_state",
        "The sign-in response did not match the attempt that was started.",
      );
    }
    pending = null;
    if (query.error) {
      throw new HelperError(
        query.error === "access_denied" ? "access_denied" : "oauth_error",
        query.error === "access_denied"
          ? failureMessage("access_denied")
          : "ChatGPT authorization did not complete.",
      );
    }
    if (typeof query.code !== "string" || query.code.length < 8 || query.code.length > 2048) {
      throw new HelperError("invalid_callback", "ChatGPT did not return a usable sign-in code.");
    }

    let issuedClientId = typeof query.client_id === "string" ? query.client_id : "";
    const state = await store.load();
    if (attempt.registering) {
      if (!issuedClientId || issuedClientId === DYNAMIC_CLIENT_ID || issuedClientId.length > 200) {
        throw new HelperError(
          "registration_incomplete",
          "ChatGPT did not finish registering this app. Sign-in was not saved.",
        );
      }
      await persist(
        upsertProfile(state, {
          profileId: attempt.profileId,
          clientId: issuedClientId,
          subject: null,
          email: null,
          name: null,
          scopes: "",
          planUsageGranted: false,
          accessToken: null,
          refreshToken: null,
          idToken: null,
          expiresAt: null,
          earliestRefreshAt: null,
        }),
      );
    } else if (issuedClientId && issuedClientId !== attempt.clientId) {
      throw new HelperError(
        "client_mismatch",
        "ChatGPT returned a different application registration. Credentials were not replaced.",
      );
    } else {
      issuedClientId = attempt.clientId;
    }

    const discovery = await loadDiscovery(fetchImpl);
    const token = await requestForm(
      fetchImpl,
      discovery.token_endpoint,
      buildCodeExchangeBody({
        clientId: issuedClientId,
        code: query.code,
        verifier: attempt.verifier,
        redirectUri: attempt.redirectUri,
      }),
    );
    if (typeof token.id_token !== "string") {
      throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
    }
    const identity = await verifyIdentity(token.id_token, issuedClientId, attempt.nonce);
    const saved = activeProfile(await store.load());
    if (saved?.subject && saved.subject !== identity.sub) {
      throw new HelperError(
        "identity_mismatch",
        "The signed-in ChatGPT account did not match the saved connection. Credentials were not replaced.",
      );
    }
    const profile = applyTokens(
      {
        profileId: attempt.profileId,
        clientId: issuedClientId,
        subject: identity.sub,
        email: typeof identity.email === "string" ? identity.email : saved?.email || null,
        name: typeof identity.name === "string" ? identity.name : saved?.name || null,
        idToken: token.id_token,
      },
      token,
    );
    let next = upsertProfile(await store.load(), profile);
    if (attempt.registering) next = rememberConnectedProfile(next, profile.profileId);
    await persist(next);
    log("info", "chatgpt_sign_in_completed", { planUsageGranted: profile.planUsageGranted });
    return { planUsageGranted: profile.planUsageGranted };
  }

  function withRefreshLock(task) {
    const run = refreshLock.then(task, task);
    refreshLock = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async function getAccessToken() {
    return withRefreshLock(async () => {
      const state = await store.load();
      const profile = activeProfile(state);
      if (!profile?.accessToken && !profile?.refreshToken) {
        throw new HelperError("not_signed_in", failureMessage("not_signed_in"), { status: 401 });
      }
      if (!profile.planUsageGranted || !scopeHas(profile.scopes, PLAN_SCOPE)) {
        throw new HelperError("plan_usage_disabled", failureMessage("plan_usage_disabled"), {
          status: 403,
        });
      }
      if (profile.accessToken && profile.expiresAt - Date.now() > 60_000) return profile.accessToken;
      if (!profile.refreshToken) {
        throw new HelperError("reauth_required", failureMessage("reauth_required"), { status: 401 });
      }
      if (!refreshAllowed(profile, Date.now())) {
        throw new HelperError(
          "refresh_not_yet_allowed",
          "ChatGPT asked this app to wait before renewing the session.",
          { status: 409 },
        );
      }
      const discovery = await loadDiscovery(fetchImpl);
      let token;
      try {
        token = await requestForm(
          fetchImpl,
          discovery.token_endpoint,
          buildRefreshBody({ clientId: profile.clientId, refreshToken: profile.refreshToken }),
        );
      } catch (error) {
        if (isUnusableRefresh(error.code)) {
          await persist(clearTokens(await store.load(), profile.profileId));
          throw new HelperError("reauth_required", failureMessage("reauth_required"), { status: 401 });
        }
        throw error;
      }
      const updated = applyTokens(profile, token);
      await persist(upsertProfile(await store.load(), updated));
      return updated.accessToken;
    });
  }

  async function disconnect() {
    for (const controller of activeStreams.values()) controller.abort();
    const profile = await currentProfile();
    if (!profile) return { disconnected: true, remoteRevocationConfirmed: false };
    let remoteRevocationConfirmed = false;
    if (profile.refreshToken) {
      try {
        const discovery = await loadDiscovery(fetchImpl);
        await requestForm(
          fetchImpl,
          discovery.revocation_endpoint,
          buildRevokeBody({ clientId: profile.clientId, refreshToken: profile.refreshToken }),
        );
        remoteRevocationConfirmed = true;
      } catch (error) {
        log("warn", "revocation_unconfirmed", { code: error.code || "unknown" });
      }
    }
    await persist(clearTokens(await store.load(), profile.profileId));
    log("info", "chatgpt_disconnected", { remoteRevocationConfirmed });
    return {
      disconnected: true,
      remoteRevocationConfirmed,
      message: remoteRevocationConfirmed
        ? "Signed out. The renewable ChatGPT session was revoked."
        : "Signed out on this computer. If remote revocation was not confirmed, disconnect the app in ChatGPT Settings, under Security and login, then Sign in with ChatGPT.",
    };
  }

  async function listModels() {
    const accessToken = await getAccessToken();
    let response;
    try {
      response = await fetchImpl(MODELS_URL, {
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      });
    } catch {
      throw new HelperError("network_error", "Could not reach the ChatGPT model catalog.", {
        status: 503,
      });
    }
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok) throw upstreamError(response.status, body);
    if (!body || !Array.isArray(body.models)) {
      throw new HelperError(
        "unexpected_model_catalog",
        "The model catalog did not match the documented ChatGPT plan response.",
        { status: 502, details: { keys: body && typeof body === "object" ? Object.keys(body) : [] } },
      );
    }
    const models = [];
    for (const model of body.models) {
      if (!model || model.visibility !== "list" || typeof model.slug !== "string") continue;
      models.push({
        slug: model.slug,
        displayName: typeof model.display_name === "string" ? model.display_name : model.slug,
        description: typeof model.description === "string" ? model.description.slice(0, 200) : "",
      });
    }
    return { models };
  }

  async function streamResponse({ model, input, instructions, reasoningEffort, lane = "answer", signal, onEvent }) {
    const key = lane === "briefing" ? "briefing" : "answer";
    activeStreams.get(key)?.abort();
    const controller = new AbortController();
    activeStreams.set(key, controller);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort);
    const started = Date.now();
    let firstDeltaMs = null;
    let terminal = null;
    try {
      const accessToken = await getAccessToken();
      if (controller.signal.aborted) {
        onEvent({ type: "cancelled" });
        return { completed: false, cancelled: true };
      }
      const body = buildResponsesBody({ model, input, instructions, reasoningEffort });
      let response;
      try {
        response = await fetchImpl(RESPONSES_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted || error?.name === "AbortError") {
          onEvent({ type: "cancelled" });
          return { completed: false, cancelled: true };
        }
        throw new HelperError("network_error", "The ChatGPT response stream could not be started.", {
          status: 503,
        });
      }
      if (!response.ok) {
        const text = await response.text();
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        const error = upstreamError(response.status, parsed);
        onEvent({ type: "failed", code: error.code, message: error.message, details: error.details });
        return { completed: false, error };
      }
      const contentType = response.headers.get("content-type") || "";
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let queued = "";
      if (!contentType.includes("text/event-stream")) {
        const first = await reader.read();
        queued = first.value ? decoder.decode(first.value, { stream: !first.done }) : "";
        const looksLikeSse = queued.startsWith("event:") || queued.startsWith("data:");
        if (!looksLikeSse) {
          let parsed = null;
          try {
            parsed = queued ? JSON.parse(queued) : null;
          } catch {
            parsed = null;
          }
          onEvent({
            type: "failed",
            code: "unexpected_stream",
            message: "ChatGPT did not return a streaming response.",
            details: {
              httpStatus: response.status,
              contentType: contentType.slice(0, 160),
              bytes: queued.length,
              previewKind: queued.startsWith("{") ? "json" : queued ? "other" : "empty",
              keys: parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed).slice(0, 12) : [],
              errorCode: parsed?.error?.code || parsed?.code || null,
            },
          });
          return { completed: false };
        }
      }
      const seenTypes = [];
      const parser = createSseParser((event) => {
        if (terminal) return;
        let payload = null;
        try {
          payload = event.data ? JSON.parse(event.data) : null;
        } catch {
          payload = null;
        }
        const type = payload?.type || event.event;
        if (type && seenTypes.length < 12 && !seenTypes.includes(type)) seenTypes.push(type);
        if (type === "response.output_text.delta" && typeof payload?.delta === "string" && payload.delta) {
          if (firstDeltaMs == null) firstDeltaMs = Date.now() - started;
          onEvent({ type: "delta", text: payload.delta });
        } else if (type === "response.completed") {
          terminal = "completed";
          onEvent({ type: "completed", elapsedMs: Date.now() - started, firstDeltaMs });
        } else if (type === "response.failed" || type === "error") {
          terminal = "failed";
          const code = payload?.response?.error?.code || payload?.error?.code || payload?.code || "response_failed";
          onEvent({ type: "failed", code, message: failureMessage(code), details: { seenTypes } });
        } else if (type === "response.incomplete") {
          terminal = "incomplete";
          onEvent({ type: "incomplete", message: "ChatGPT ended the response before it was complete.", details: { seenTypes } });
        }
      });
      if (queued) parser.push(queued);
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.flush();
      if (!terminal) {
        terminal = "incomplete";
        onEvent({
          type: "incomplete",
          message: "The response stream ended before completion.",
          details: { seenTypes },
        });
      }
      return { completed: terminal === "completed", firstDeltaMs, elapsedMs: Date.now() - started };
    } catch (error) {
      if (controller.signal.aborted || error?.name === "AbortError") {
        if (!terminal) onEvent({ type: "cancelled" });
        return { completed: false, cancelled: true };
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (activeStreams.get(key) === controller) activeStreams.delete(key);
    }
  }

  function cancelActive() {
    activeStreams.get("answer")?.abort();
  }

  return {
    getStatus,
    beginSignIn,
    handleCallback,
    disconnect,
    listModels,
    streamResponse,
    cancelActive,
  };
}
