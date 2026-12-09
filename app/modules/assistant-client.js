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

export function createAssistantClient({ fetchImpl = fetch, token }) {
  let model = "";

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
      if (model) return model;
      const response = await request("/api/models");
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body?.error?.message || "The ChatGPT model list is unavailable.");
      model = chooseAnswerModel(body.models);
      if (!model) throw new Error("No ChatGPT model is available for this account.");
      return model;
    },
    async streamAnswer({ messages, instructions, signal, onDelta }) {
      const selected = await this.ensureModel();
      const response = await request("/api/responses/stream", {
        method: "POST",
        json: true,
        signal,
        body: JSON.stringify({
          model: selected,
          input: messages,
          instructions: instructions || buildVoiceInstructions({ defaultPrompt: await loadDefaultPrompt() }),
          reasoningEffort: "low",
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body?.error?.message || "ChatGPT did not start an answer.");
      }
      let text = "";
      let failed = "";
      await readSse(response, (_event, payload) => {
        if (payload.type === "delta" && payload.text) {
          text += payload.text;
          onDelta(text);
        } else if (payload.type === "failed" || payload.type === "incomplete") {
          failed = payload.message || "ChatGPT did not finish the answer.";
        }
      });
      if (failed) throw new Error(failed);
      return text.trim();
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
