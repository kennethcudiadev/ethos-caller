import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { HelperError } from "./errors.js";
import { protectBuffer, unprotectBuffer } from "./dpapi.js";
import { sha256Hex, safeEqual, randomUrlToken } from "./secret.js";

const HOST_ID = /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createMemoryStore(initialHostId = null) {
  let hostId = initialHostId;
  let state = { version: 1, activeProfileId: null, profiles: [] };
  return {
    async ensureHostId() {
      if (!hostId) hostId = `urn:uuid:${crypto.randomUUID()}`;
      return hostId;
    },
    async load() {
      if (state.hostId && hostId && state.hostId !== hostId) {
        throw new HelperError(
          "host_mismatch",
          "Saved ChatGPT credentials belong to a different installation host. They were not overwritten.",
        );
      }
      return structuredClone(state);
    },
    async save(next) {
      validateState(next);
      state = structuredClone(next);
    },
  };
}

function validateState(state) {
  if (!state || state.version !== 1 || !Array.isArray(state.profiles)) {
    throw new HelperError(
      "credential_store_invalid",
      "Refusing to save an invalid credential state.",
    );
  }
}

export function createFileStore(dataDir) {
  const hostPath = path.join(dataDir, "host.json");
  const credentialPath = path.join(dataDir, "credentials.dpapi");

  async function ensureHostId() {
    await fs.mkdir(dataDir, { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(hostPath, "utf8"));
      if (typeof parsed.hostId === "string" && HOST_ID.test(parsed.hostId)) return parsed.hostId;
      throw new HelperError(
        "host_id_invalid",
        "The saved installation id is invalid. It was not replaced.",
      );
    } catch (error) {
      if (error instanceof HelperError) throw error;
      if (error.code !== "ENOENT") throw error;
    }
    const hostId = `urn:uuid:${crypto.randomUUID()}`;
    await fs.writeFile(hostPath, JSON.stringify({ version: 1, hostId }, null, 2));
    return hostId;
  }

  return {
    ensureHostId,
    async load() {
      const hostId = await ensureHostId();
      let blob;
      try {
        blob = await fs.readFile(credentialPath);
      } catch (error) {
        if (error.code === "ENOENT") return { version: 1, activeProfileId: null, profiles: [] };
        throw error;
      }
      let state;
      try {
        state = JSON.parse((await unprotectBuffer(blob)).toString("utf8"));
      } catch (error) {
        if (error instanceof HelperError) throw error;
        throw new HelperError(
          "credential_store_invalid",
          "Saved ChatGPT credentials could not be read. They were not overwritten.",
        );
      }
      validateState(state);
      if (state.hostId && state.hostId !== hostId) {
        throw new HelperError(
          "host_mismatch",
          "Saved ChatGPT credentials belong to a different installation host. They were not overwritten.",
        );
      }
      return state;
    },
    async save(next) {
      validateState(next);
      const hostId = await ensureHostId();
      if (next.hostId && next.hostId !== hostId) {
        throw new HelperError(
          "host_mismatch",
          "Saved ChatGPT credentials belong to a different installation host. They were not overwritten.",
        );
      }
      const payload = { ...next, hostId };
      const protectedBytes = await protectBuffer(Buffer.from(JSON.stringify(payload), "utf8"));
      const temporary = `${credentialPath}.${crypto.randomUUID()}.tmp`;
      await fs.mkdir(dataDir, { recursive: true });
      await fs.writeFile(temporary, protectedBytes);
      try {
        await fs.rm(credentialPath, { force: true });
        await fs.rename(temporary, credentialPath);
      } catch (error) {
        await fs.rm(temporary, { force: true });
        throw error;
      }
    },
  };
}

export async function loadOrCreatePairing(file, { reset = false } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (!reset) {
    try {
      const hash = (await fs.readFile(file, "utf8")).trim();
      if (/^[a-f0-9]{64}$/.test(hash)) {
        return {
          token: null,
          verify(candidate) {
            return safeEqual(sha256Hex(String(candidate || "")), hash);
          },
        };
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const token = randomUrlToken(32);
  const hash = sha256Hex(token);
  await fs.writeFile(file, hash);
  return {
    token,
    verify(candidate) {
      return safeEqual(sha256Hex(String(candidate || "")), hash);
    },
  };
}
