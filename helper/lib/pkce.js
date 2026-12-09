import crypto from "node:crypto";
import { randomUrlToken } from "./secret.js";

export function createPkce() {
  const verifier = randomUrlToken(32);
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}
