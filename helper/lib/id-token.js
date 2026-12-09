import crypto from "node:crypto";
import { EXPECTED_ISSUER } from "./constants.js";
import { HelperError } from "./errors.js";
import { safeEqual } from "./secret.js";

let jwksCache = null;

export function resetJwksCache() {
  jwksCache = null;
}

function decodeBase64Url(value) {
  const padding = value.length % 4 === 0 ? "" : "=".repeat(4 - (value.length % 4));
  return Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/") + padding, "base64");
}

export async function loadJwks(fetchImpl, jwksUri, now = Date.now()) {
  if (jwksCache && jwksCache.fetchImpl === fetchImpl && jwksCache.uri === jwksUri && jwksCache.expires > now) {
    return jwksCache.keys;
  }
  let response;
  try {
    response = await fetchImpl(jwksUri, { headers: { Accept: "application/json" } });
  } catch {
    throw new HelperError("jwks_unavailable", "Could not load ChatGPT signing keys.", {
      status: 503,
    });
  }
  if (!response.ok) {
    throw new HelperError("jwks_unavailable", "Could not load ChatGPT signing keys.", {
      status: 503,
    });
  }
  const body = await response.json();
  if (!body || !Array.isArray(body.keys)) {
    throw new HelperError(
      "jwks_unavailable",
      "ChatGPT signing keys were not in the expected format.",
      { status: 502 },
    );
  }
  jwksCache = { fetchImpl, uri: jwksUri, expires: now + 10 * 60 * 1000, keys: body.keys };
  return body.keys;
}

export function verifyIdToken(idToken, { keys, audience, nonce, now = Date.now() }) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3 || parts.some((part) => !part)) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  let header;
  let payload;
  try {
    header = JSON.parse(decodeBase64Url(parts[0]).toString("utf8"));
    payload = JSON.parse(decodeBase64Url(parts[1]).toString("utf8"));
  } catch {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  const jwk = keys.find((key) => key?.kid === header.kid && key.kty === "RSA");
  if (!jwk) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.", {
      details: { reason: "unknown_kid" },
    });
  }
  const signingKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(`${parts[0]}.${parts[1]}`);
  const signature = decodeBase64Url(parts[2]);
  if (!verifier.verify(signingKey, signature)) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  if (payload.iss !== EXPECTED_ISSUER) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(audience)) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  const nowSeconds = Math.floor(now / 1000);
  if (typeof payload.exp !== "number" || payload.exp + 5 < nowSeconds) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  if (typeof payload.iat !== "number" || payload.iat - 5 > nowSeconds) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf - 5 > nowSeconds)) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  if (typeof payload.sub !== "string" || !payload.sub.trim()) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  if (!safeEqual(String(payload.nonce || ""), nonce)) {
    throw new HelperError("invalid_id_token", "ChatGPT did not return a verifiable identity.");
  }
  return payload;
}
