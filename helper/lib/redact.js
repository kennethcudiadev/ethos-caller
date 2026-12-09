const BEARER = /Bearer\s+[A-Za-z0-9._~+/-]+=*/g;
const QUERY_SECRET =
  /(access_token|refresh_token|id_token|code_verifier|code|id_token_hint)=([^&\s]+)/gi;

export function redactText(value) {
  return String(value)
    .replace(BEARER, "Bearer [redacted]")
    .replace(QUERY_SECRET, "$1=[redacted]");
}

const SECRET_KEYS = new Set([
  "access_token",
  "accesstoken",
  "refresh_token",
  "refreshtoken",
  "id_token",
  "idtoken",
  "code",
  "code_verifier",
  "verifier",
  "authorization",
  "id_token_hint",
  "pairingtoken",
  "token",
]);

export function redactValue(value, depth = 0) {
  if (depth > 4 || value == null) return value;
  if (typeof value === "string") return redactText(value);
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  const output = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = SECRET_KEYS.has(key.toLowerCase()) ? "[redacted]" : redactValue(item, depth + 1);
  }
  return output;
}
