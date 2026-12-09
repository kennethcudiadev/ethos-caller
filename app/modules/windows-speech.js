import { connectSpeechHost } from "../bus.js";

export function encodePcm(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const width = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += width) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(offset + width, bytes.length)));
  }
  return btoa(binary);
}

function openRecognitionContext() {
  try {
    return new AudioContext({ sampleRate: 16000 });
  } catch {
    return new AudioContext();
  }
}

function waitFor(inbox, type, timeoutMs) {
  const existing = inbox.findIndex((message) => message.type === type || message.type === "error");
  if (existing >= 0) {
    const message = inbox.splice(existing, 1)[0];
    if (message.type === "error" && type !== "error") return Promise.reject(new Error(message.message || "The Windows speech host failed."));
    return Promise.resolve(message);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      inbox._waiters = inbox._waiters.filter((waiter) => waiter !== waiterEntry);
      reject(new Error(`The Windows speech host did not send ${type}.`));
    }, timeoutMs);
    const waiterEntry = {
      accept(message) {
        if (message.type !== type && message.type !== "error") return false;
        clearTimeout(timer);
        if (message.type === "error" && type !== "error") reject(new Error(message.message || "The Windows speech host failed."));
        else resolve(message);
        return true;
      },
    };
    inbox._waiters.push(waiterEntry);
  });
}

function deliver(inbox, message) {
  const waiter = inbox._waiters.findIndex((entry) => entry.accept(message));
  if (waiter >= 0) {
    inbox._waiters.splice(waiter, 1);
    return;
  }
  inbox.push(message);
}

export function createNativeSpeechForwarder(handlers) {
  const onEvent = handlers?.onEvent || (() => {});
  const inbox = [];
  inbox._waiters = [];
  let port = null;
  let seq = 0;
  let awaiting = false;
  let stopped = false;
  const pending = [];
  const state = {
    droppedChunks: 0,
    droppedFrames: 0,
    hostDrops: 0,
    acks: 0,
    maxQueuedMs: 0,
    maxWaitMs: 0,
    startedAt: 0,
    producedPackets: 0,
    inputFrames: 0,
    processCalls: 0,
    lastQuantum: 0,
    sentBytes: 0,
    sentSamples: 0,
    hostWritten: 0,
    hostChunkBytes: 0,
    chunkMin: 0,
    chunkMax: 0,
    seqGaps: 0,
    maxPending: 0,
    pendingLength: 0,
    maxHandleMs: 0,
    firstAckPageMs: 0,
    lastAckPageMs: 0,
    ackGaps: { n: 0, sum: 0, max: 0, under80: 0, to120: 0, to160: 0, to220: 0, to400: 0, over400: 0 },
  };

  function publish(message) {
    message.at = performance.now();
    message.pageMs = state.startedAt ? Math.round(message.at - state.startedAt) : 0;
    onEvent(message, state);
  }

  function pump() {
    if (awaiting || stopped || !port || !pending.length) return;
    const next = pending.shift();
    seq += 1;
    state.sentBytes += next.byteLength;
    state.sentSamples += next.byteLength / 2;
    state.pendingLength = pending.length;
    awaiting = true;
    port.postMessage({ type: "audio", seq, pcm: next.b64 });
  }

  function rememberAck(message) {
    state.maxQueuedMs = Math.max(state.maxQueuedMs, Number(message.queuedMs) || 0);
    state.maxWaitMs = Math.max(state.maxWaitMs, Number(message.waitMs) || 0);
    state.maxHandleMs = Math.max(state.maxHandleMs, Number(message.handleMs) || 0);
    const chunkBytes = Number(message.bytes) || 0;
    if (chunkBytes) {
      state.hostChunkBytes += chunkBytes;
      state.chunkMin = state.chunkMin ? Math.min(state.chunkMin, chunkBytes) : chunkBytes;
      state.chunkMax = Math.max(state.chunkMax, chunkBytes);
    }
    if (Number(message.written) >= 0 && message.written != null) state.hostWritten = Number(message.written);
    const ackSeq = Number(message.seq) || 0;
    if (ackSeq !== state.acks) state.seqGaps += 1;
    publish(message);
    if (!state.firstAckPageMs) state.firstAckPageMs = message.pageMs;
    else {
      const gap = message.pageMs - state.lastAckPageMs;
      const gaps = state.ackGaps;
      gaps.n += 1;
      gaps.sum += gap;
      gaps.max = Math.max(gaps.max, gap);
      if (gap < 80) gaps.under80 += 1;
      else if (gap <= 120) gaps.to120 += 1;
      else if (gap <= 160) gaps.to160 += 1;
      else if (gap <= 220) gaps.to220 += 1;
      else if (gap <= 400) gaps.to400 += 1;
      else gaps.over400 += 1;
    }
    state.lastAckPageMs = message.pageMs;
    pump();
  }

  return {
    state,
    async start() {
      stopped = false;
      state.startedAt = performance.now();
      port = connectSpeechHost();
      port.onMessage.addListener((message) => {
        if (message?.type === "ack") {
          awaiting = false;
          state.acks += 1;
          if (message.accepted === false) state.hostDrops += 1;
          rememberAck(message);
          return;
        }
        if (message?.type === "ready" || message?.type === "started" || message?.type === "error") deliver(inbox, message);
        publish(message);
      });
      port.onDisconnect.addListener(() => {
        const reason = "The Windows speech host disconnected.";
        deliver(inbox, { type: "error", message: reason });
        if (!stopped) publish({ type: "disconnected", message: reason });
      });
      await waitFor(inbox, "ready", 8000);
      port.postMessage({ type: "start", sampleRate: 16000 });
      await waitFor(inbox, "started", 8000);
      pump();
    },
    pushEncoded(b64, byteLength) {
      if (!b64 || stopped) return;
      const size = Number(byteLength) || 0;
      if (!size) return;
      state.producedPackets += 1;
      if (pending.length >= 20) {
        state.droppedChunks += 1;
        pending.shift();
      }
      pending.push({ b64, byteLength: size });
      state.pendingLength = pending.length;
      state.maxPending = Math.max(state.maxPending, pending.length);
      pump();
    },
    noteCapture(stats) {
      state.inputFrames = Number(stats.inputFrames) || state.inputFrames;
      state.processCalls = Number(stats.processCalls) || state.processCalls;
      state.lastQuantum = Number(stats.lastQuantum) || state.lastQuantum;
      state.droppedFrames = Number(stats.droppedFrames) || state.droppedFrames;
    },
    stop() {
      stopped = true;
      pending.length = 0;
      try { port?.postMessage({ type: "stop" }); } catch { /* host already gone */ }
      const current = port;
      port = null;
      setTimeout(() => {
        try { current?.disconnect(); } catch { /* already disconnected */ }
      }, 400);
    },
  };
}

export async function captureSelectedTrack(track, onFrame, sourceId = track?.getSettings().deviceId) {
  if (!track || track.readyState !== "live") throw new Error("The selected track is not live.");
  if (!sourceId) throw new Error("The selected track has no device id.");
  let context = openRecognitionContext();
  const clock = () => (context ? {
    sampleRate: context.sampleRate,
    currentTime: context.currentTime,
    state: context.state,
    baseLatency: context.baseLatency,
    outputLatency: context.outputLatency,
    documentVisibility: document.visibilityState,
  } : null);
  globalThis.__frogvoiceAudioClock = clock;
  if (context.state !== "running") await context.resume();
  await context.audioWorklet.addModule(new URL("../scripts/pcm-worklet.js", import.meta.url));
  const source = context.createMediaStreamSource(new MediaStream([track]));
  const node = new AudioWorkletNode(context, "frogvoice-pcm-downsampler");
  const mute = context.createGain();
  mute.gain.value = 0;
  // A silent capture graph falls to about two thirds speed. This quiet tone keeps that clock realtime.
  const keepAlive = context.createOscillator();
  keepAlive.frequency.value = 30;
  const keepGain = context.createGain();
  keepGain.gain.value = 0.02;
  keepAlive.connect(keepGain);
  keepGain.connect(context.destination);
  keepAlive.start();
  node.port.onmessage = (event) => {
    if (event.data?.type !== "pcm") return;
    onFrame({ ...event.data, clock: clock() });
  };
  source.connect(node);
  node.connect(mute);
  mute.connect(context.destination);
  return {
    deviceId: sourceId,
    label: track.label || "",
    stop() {
      try { keepAlive.stop(); } catch { /* already stopped */ }
      try { keepGain.disconnect(); } catch { /* already gone */ }
      try { node.disconnect(); } catch { /* already gone */ }
      try { source.disconnect(); } catch { /* already gone */ }
      try { mute.disconnect(); } catch { /* already gone */ }
      try { context?.close(); } catch { /* already closed */ }
      context = null;
      globalThis.__frogvoiceAudioClock = () => null;
    },
  };
}

