const connectListeners = [];
const profileListeners = [];

function storageArea(bucket, key) {
  function read() {
    try { return JSON.parse(bucket.getItem(key) || "{}"); } catch { return {}; }
  }
  function write(value) {
    bucket.setItem(key, JSON.stringify(value));
  }
  return {
    get(keys) {
      const all = read();
      if (keys == null) return Promise.resolve({ ...all });
      if (typeof keys === "string") return Promise.resolve({ [keys]: all[keys] });
      if (Array.isArray(keys)) {
        const picked = {};
        for (const name of keys) picked[name] = all[name];
        return Promise.resolve(picked);
      }
      return Promise.resolve({ ...all });
    },
    set(values) {
      write({ ...read(), ...values });
      return Promise.resolve();
    },
  };
}

function linkPorts(left, right) {
  left.postMessage = (message) => right.receive(message);
  right.postMessage = (message) => left.receive(message);
  left.disconnect = () => right.fireDisconnect();
  right.disconnect = () => left.fireDisconnect();
}

function createPort(name) {
  const listeners = [];
  const disconnects = [];
  const queued = [];
  return {
    name,
    onMessage: { addListener(fn) { listeners.push(fn); while (queued.length) fn(queued.shift()); } },
    onDisconnect: { addListener(fn) { disconnects.push(fn); } },
    postMessage() {},
    disconnect() {},
    receive(message) {
      if (!listeners.length) queued.push(message);
      else for (const listener of listeners) listener(message);
    },
    fireDisconnect() {
      for (const listener of disconnects) listener();
    },
  };
}

export const local = storageArea(localStorage, "ethos.local");
export const session = storageArea(sessionStorage, "ethos.session");

export function connect(name) {
  const caller = createPort(name || "");
  const receiver = createPort(name || "");
  linkPorts(caller, receiver);
  for (const listener of connectListeners) listener(receiver);
  return caller;
}

export function onConnect(listener) {
  connectListeners.push(listener);
}

export function connectSpeechHost() {
  const port = createPort("speech-host");
  const socket = new WebSocket("ws://127.0.0.1:8765/desktop/speech");
  socket.binaryType = "arraybuffer";
  const pending = [];
  socket.addEventListener("open", () => {
    while (pending.length) socket.send(pending.shift());
  });
  socket.addEventListener("message", (event) => {
    const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data);
    try { port.receive(JSON.parse(text)); } catch { /* ignore a bad host frame */ }
  });
  socket.addEventListener("close", () => port.fireDisconnect());
  port.postMessage = (message) => {
    const text = JSON.stringify(message);
    if (socket.readyState === WebSocket.OPEN) socket.send(text);
    else pending.push(text);
  };
  port.disconnect = () => socket.close();
  return port;
}

export function onProfile(listener) {
  profileListeners.push(listener);
}

function deliverProfile(profileId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(profileId || ""))) return;
  for (const listener of profileListeners) listener(String(profileId));
}

window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.data?.type !== "ETHOS_CHAT_PROFILE") return;
  deliverProfile(event.data.profileId);
});

window.addEventListener("storage", (event) => {
  if (event.key !== "ethos.local" || !event.newValue) return;
  try { deliverProfile(JSON.parse(event.newValue).ethosChatProfileId); } catch { /* ignore a bad store */ }
});

const HELPER_TOKEN_KEY = "ethosHelperToken";
let pairingRequest;
export async function helperToken(forceNew = false) {
  if (!forceNew) {
    const stored = await local.get(HELPER_TOKEN_KEY);
    if (stored?.[HELPER_TOKEN_KEY]) return stored[HELPER_TOKEN_KEY];
  }
  if (!pairingRequest) pairingRequest = pairHelper().finally(() => { pairingRequest = null; });
  return pairingRequest;
}

async function pairHelper() {
  const response = await fetch("http://127.0.0.1:8765/api/pair", {
    method: "POST",
    headers: { "X-Ethos-Request": "1" },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.token) throw new Error(body?.error?.message || "The local helper is not running.");
  await local.set({ [HELPER_TOKEN_KEY]: body.token });
  return body.token;
}

