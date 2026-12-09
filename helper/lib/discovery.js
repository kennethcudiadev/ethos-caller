import { DISCOVERY_URL, EXPECTED_ISSUER } from "./constants.js";
import { HelperError } from "./errors.js";

let cached = null;

export function resetDiscoveryCache() {
  cached = null;
}

export async function loadDiscovery(fetchImpl = fetch, now = Date.now()) {
  if (cached && cached.fetchImpl === fetchImpl && cached.expires > now) return cached.value;
  let response;
  try {
    response = await fetchImpl(DISCOVERY_URL, {
      headers: { Accept: "application/json" },
    });
  } catch {
    throw new HelperError(
      "discovery_unavailable",
      "Could not read the ChatGPT sign-in configuration.",
      { status: 503 },
    );
  }
  if (!response.ok) {
    throw new HelperError(
      "discovery_unavailable",
      "Could not read the ChatGPT sign-in configuration.",
      { status: 503 },
    );
  }
  const body = await response.json();
  if (body?.issuer !== EXPECTED_ISSUER) {
    throw new HelperError(
      "discovery_mismatch",
      "The ChatGPT sign-in configuration issuer was not the expected production issuer.",
      { status: 502 },
    );
  }
  const fields = [
    "authorization_endpoint",
    "token_endpoint",
    "jwks_uri",
    "revocation_endpoint",
  ];
  const value = { issuer: body.issuer };
  for (const field of fields) {
    const endpoint = body[field];
    if (typeof endpoint !== "string" || !endpoint.startsWith("https://auth.openai.com/")) {
      throw new HelperError(
        "discovery_mismatch",
        "The ChatGPT sign-in configuration did not match the expected host.",
        { status: 502 },
      );
    }
    value[field] = endpoint;
  }
  cached = { fetchImpl, expires: now + 10 * 60 * 1000, value };
  return value;
}
