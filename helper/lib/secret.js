import crypto from "node:crypto";

export function randomUrlToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function safeEqual(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue));
  const right = Buffer.from(String(rightValue));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function scopeHas(scope, name) {
  return String(scope || "")
    .split(/\s+/)
    .filter(Boolean)
    .includes(name);
}
