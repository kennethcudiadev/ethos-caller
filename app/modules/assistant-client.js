import { buildVoiceInstructions } from "./answer-context.js";

const HELPER = "http://127.0.0.1:8765";
let defaultPromptRequest;

export function loadDefaultPrompt() {
  if (!defaultPromptRequest) {
    defaultPromptRequest = fetch("/default-prompt.txt", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not read default-prompt.txt.");
        const text = (await response.text()).trim();
        if (!text) throw new Error("default-prompt.txt is empty.");
        return text;
      }).catch((error) => {
        defaultPromptRequest = undefined;
        throw error;
      });
  }
  return defaultPromptRequest;
}

function modelVersion(slug) {
  const match = String(slug).match(/^gpt-(\d+)(?:\.(\d+))?(?:-|$)/);
  if (!match) return -1;
  return Number(match[1]) * 1000 + Number(match[2] || 0);
}

export function chooseAnswerModel(models) {
  const listed = (Array.isArray(models) ? models : []).filter((model) => typeof model?.slug === "string" && model.slug);
  const newest = (items) => items.slice().sort((left, right) => modelVersion(right.slug) - modelVersion(left.slug) || left.slug.localeCompare(right.slug))[0];
  const everyday = listed.filter((model) => /-sol$/.test(model.slug));
  if (everyday.length) return newest(everyday).slug;
  const fast = listed.filter((model) => /-luna$/.test(model.slug) || /\bfast\b/i.test(model.description || ""));
  if (fast.length) return newest(fast).slug;
  return listed[0]?.slug || "";
}

export function helperHeaders(token, json = false) {
  return {
    "X-Ethos-Request": "1",
    Authorization: `Bearer ${token}`,
    ...(json ? { "Content-Type": "application/json" } : {}),
  };
}

export async function readSse(response, onEvent) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let splitAt = buffer.indexOf("\n\n");
    while (splitAt >= 0) {
      const raw = buffer.slice(0, splitAt);
      buffer = buffer.slice(splitAt + 2);
      let eventName = "message";
      const data = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trim());
      }
      if (data.length) onEvent(eventName, JSON.parse(data.join("\n")));
      splitAt = buffer.indexOf("\n\n");
    }
  }
}

// The model catalog rarely changes. Reading it once per answer added a round trip before every reply.
const MODEL_TTL_MS = 30 * 60 * 1000;
let cachedModel = { slug: "", at: 0 };

export function forgetAnswerModel() {
  cachedModel = { slug: "", at: 0 };
}

export function createAssistantClient({ fetchImpl = fetch, token }) {

  async function request(path, options = {}) {
    const headers = { ...helperHeaders(token, options.json === true), ...(options.headers || {}) };
    let response;
    try {
      response = await fetchImpl(`${HELPER}${path}`, {
        method: options.method,
        body: options.body,
        signal: options.signal,
        cache: "no-store",
        headers,
      });
    } catch {
      throw new Error("The local helper is not running.");
    }
    return response;
  }

  return {
    async disconnect() {
      forgetAnswerModel();
      const response = await request("/api/auth/disconnect", { method: "POST" });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.disconnected) throw new Error(body?.error?.message || "ChatGPT could not be disconnected.");
      return body;
    },
    async status() {
      const response = await request("/api/status");
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error?.message || "ChatGPT status is unavailable.");
      return body;
    },
    async ensureModel() {
      if (cachedModel.slug && Date.now() - cachedModel.at < MODEL_TTL_MS) return cachedModel.slug;
      let response;
      let body = {};
      try {
        response = await request("/api/models");
        body = await response.json().catch(() => ({}));
      } catch (error) {
        if (cachedModel.slug) return cachedModel.slug;
        throw error;
      }
      if (!response.ok) {
        if (cachedModel.slug) return cachedModel.slug;
        throw new Error(body?.error?.message || "The ChatGPT model list is unavailable.");
      }
      const model = chooseAnswerModel(body.models);
      if (!model) throw new Error("No ChatGPT model is available for this account.");
      cachedModel = { slug: model, at: Date.now() };
      return model;
    },
    // firstTokenMs and idleMs stop a stream that has gone quiet, so a hung request becomes a
    // quick retry instead of silence on the call. A failure carries the text received so far.
    async streamAnswer({ messages, instructions, signal, onDelta = () => {}, lane = "answer", firstTokenMs = 0, idleMs = 0 }) {
      const selected = await this.ensureModel();
      const watchdog = new AbortController();
      const forward = () => watchdog.abort();
      if (signal?.aborted) watchdog.abort();
      signal?.addEventListener("abort", forward);
      let stalled = false;
      let timer = 0;
      const arm = (ms) => {
        clearTimeout(timer);
        if (ms > 0) timer = setTimeout(() => { stalled = true; watchdog.abort(); }, ms);
      };
      let text = "";
      try {
        arm(firstTokenMs);
        let response;
        try {
          response = await request("/api/responses/stream", {
            method: "POST",
            json: true,
            signal: watchdog.signal,
            body: JSON.stringify({
              model: selected,
              input: messages,
              instructions: instructions || buildVoiceInstructions({ defaultPrompt: await loadDefaultPrompt() }),
              reasoningEffort: "low",
              lane,
            }),
          });
        } catch (error) {
          if (stalled) throw new Error("ChatGPT took too long to start the answer.");
          throw error;
        }
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          throw new Error(body?.error?.message || "ChatGPT did not start an answer.");
        }
        let failed = "";
        try {
          await readSse(response, (_event, payload) => {
            if (payload.type === "delta" && payload.text) {
              text += payload.text;
              arm(idleMs);
              onDelta(text);
            } else if (payload.type === "failed" || payload.type === "incomplete") {
              failed = payload.message || "ChatGPT did not finish the answer.";
            }
          });
        } catch (error) {
          if (!stalled) throw error;
          failed = text ? "ChatGPT stopped in the middle of the answer." : "ChatGPT took too long to start the answer.";
        }
        if (failed) {
          const error = new Error(failed);
          error.partial = text.trim();
          throw error;
        }
        return text.trim();
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", forward);
      }
    },
    async transcribe(wav) {
      const response = await request("/api/transcribe", {
        method: "POST",
        headers: { "Content-Type": "audio/wav" },
        body: wav,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) return "";
      return String(body.text || "").replace(/\s+/g, " ").trim();
    },
    async listVoices() {
      const response = await request("/api/tts/voices");
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !Array.isArray(body.voices)) throw new Error(body?.error?.message || "Windows voices are unavailable.");
      return body.voices;
    },
    async synthesize(text, voice = "", speed = 1.05) {
      const response = await request("/api/tts", {
        method: "POST",
        json: true,
        body: JSON.stringify({ text, speed, voice }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body?.error?.message || "Windows speech synthesis failed.");
      }
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}
