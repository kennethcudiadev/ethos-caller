import { connect, helperToken } from "../bus.js";
import { callerAudio } from "../modules/caller-audio.js";
import { helperHeaders } from "../modules/assistant-client.js";
import { resolvePlaybackSink } from "../modules/voice-session.js";
import { captureSelectedTrack, encodePcm } from "../modules/windows-speech.js";

let captureBus = null;
let captureGraph = null;
let captureStream = null;
let systemCapture = null;
let starting = false;
let reconnectTimer = 0;

function postCapture(message) {
  try { captureBus?.postMessage(message); } catch { /* worker restarting */ }
}

function connectCaptureBus() {
  if (captureBus) return;
  clearTimeout(reconnectTimer);
  try {
    captureBus = connect("speech-capture");
  } catch {
    reconnectTimer = setTimeout(connectCaptureBus, 300);
    return;
  }
  captureBus.onMessage.addListener(onCaptureMessage);
  captureBus.onDisconnect.addListener(() => {
    stopCapture();
    captureBus = null;
    reconnectTimer = setTimeout(connectCaptureBus, 300);
  });
}

function pcmLevel(buffer) {
  if (!buffer?.byteLength) return 0;
  const samples = new Int16Array(buffer);
  let sum = 0;
  let count = 0;
  const step = Math.max(1, Math.floor(samples.length / 320));
  for (let index = 0; index < samples.length; index += step) {
    const sample = samples[index] / 32768;
    sum += sample * sample;
    count += 1;
  }
  if (!count) return 0;
  return Math.min(1, Math.sqrt(sum / count) * 3.2);
}

function decodeBase64(value) {
  const binary = atob(value || "");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function closeSession(session) {
  try { session?.source?.stop(); } catch { /* already stopped */ }
  try { session?.monitorSource?.stop(); } catch { /* already stopped */ }
  session?.context.close().catch(() => {});
  session?.monitor?.close().catch(() => {});
}

function stopPlayback(notify) {
  const current = speech;
  speechToken += 1;
  speech = null;
  speechClose = "";
  closeSession(current);
  if (notify && current?.id) postCapture({ type: "playback-ended", id: current.id });
}

let speech = null;
let speechToken = 0;
let speechClose = "";
let speechChain = Promise.resolve();

function pumpSpeech() {
  const session = speech;
  if (!session || session.playing) return;
  const buffer = session.queue.shift();
  if (!buffer) {
    if (!session.closed) return;
    speech = null;
    closeSession(session);
    postCapture({ type: "playback-ended", id: session.id });
    return;
  }
  const source = session.context.createBufferSource();
  source.buffer = buffer;
  source.connect(session.context.destination);
  session.source = source;
  session.playing = true;
  source.onended = () => {
    if (speech !== session) return;
    session.playing = false;
    session.source = null;
    pumpSpeech();
  };
  source.start();
  if (session.monitor) {
    try {
      const copy = session.monitor.createBufferSource();
      copy.buffer = buffer;
      copy.connect(session.monitor.destination);
      copy.start();
      session.monitorSource = copy;
    } catch { /* the monitor is optional; the call still gets the answer */ }
  }
  postCapture({ type: "playback-chunk", id: session.id, duration: buffer.duration });
}

async function openSink(deviceId) {
  const context = new AudioContext();
  if (typeof context.setSinkId !== "function") {
    context.close().catch(() => {});
    throw new Error("This window cannot choose a speaker.");
  }
  try {
    await context.setSinkId(deviceId);
  } catch (error) {
    context.close().catch(() => {});
    throw new Error(error?.message || "The selected speaker could not be opened.");
  }
  if (context.state !== "running") await context.resume().catch(() => {});
  return context;
}

async function playWav(b64, id, sinkId, sinkLabel, monitorId, monitorLabel) {
  if (speech && speech.id !== id) stopPlayback(false);
  const token = speechToken;
  if (!speech || speech.id !== id) {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const sink = resolvePlaybackSink(devices, sinkId, sinkLabel);
    if (!sink) throw new Error("Choose a speaker before the answer can be spoken.");
    const context = await openSink(sink.deviceId);
    let monitor = null;
    const listen = (monitorId || monitorLabel)
      ? devices.find((device) => device.kind === "audiooutput" && ((monitorId && device.deviceId === monitorId) || (monitorLabel && device.label === monitorLabel)))
      : null;
    if (listen && listen.deviceId !== sink.deviceId) {
      monitor = await openSink(listen.deviceId).catch(() => null);
    }
    if (token !== speechToken) {
      context.close().catch(() => {});
      monitor?.close().catch(() => {});
      return;
    }
    speech = { context, monitor, source: null, monitorSource: null, id, queue: [], playing: false, closed: false };
  }
  const bytes = decodeBase64(b64);
  const buffer = await speech.context.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  if (token !== speechToken || speech?.id !== id) return;
  speech.queue.push(buffer);
  if (speechClose === id) speech.closed = true;
  pumpSpeech();
}

function enqueueSpeech(message) {
  const play = () => playWav(message.b64, message.id, message.sinkId, message.sinkLabel, message.monitorId, message.monitorLabel);
  const run = speechChain.then(play, play);
  speechChain = run.then(() => {}, () => {});
  return run;
}

function finishSpeech(id) {
  speechClose = id;
  if (!speech || speech.id !== id) return;
  speech.closed = true;
  pumpSpeech();
}

function enqueueFinish(id) {
  const run = speechChain.then(() => finishSpeech(id), () => finishSpeech(id));
  speechChain = run.then(() => {}, () => {});
}

function stopCapture() {
  systemCapture?.abort();
  systemCapture = null;
  const current = captureGraph;
  captureGraph = null;
  current?.stop();
  for (const track of captureStream?.getTracks() || []) track.stop();
  captureStream = null;
}

async function startSystemCapture() {
  const controller = new AbortController();
  systemCapture = controller;
  try {
    const response = await fetch("/api/audio/system", {
      method: "POST", headers: helperHeaders(await helperToken()), signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.error?.message || "Windows system audio is unavailable.");
    }
    if (controller.signal.aborted) return;
    postCapture({ type: "started", deviceId: callerAudio.deviceId, label: callerAudio.label, readyState: "live" });
    const reader = response.body.getReader();
    const packet = new Uint8Array(3200); // 100 ms of mono, 16-bit, 16 kHz PCM.
    let filled = 0;
    let frames = 0;
    while (!controller.signal.aborted) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Windows system audio stopped. Check your playback device and start listening again.");
      for (let offset = 0; offset < value.length;) {
        const count = Math.min(packet.length - filled, value.length - offset);
        packet.set(value.subarray(offset, offset + count), filled);
        offset += count;
        filled += count;
        if (filled !== packet.length) continue;
        frames += 1600;
        postCapture({ type: "pcm", byteLength: filled, b64: encodePcm(packet.buffer), level: pcmLevel(packet.buffer), inputFrames: frames });
        filled = 0;
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      postCapture({ type: "speech", message: { type: "error", message: error.message }, delivery: {} });
    }
  } finally {
    controller.abort();
    if (systemCapture === controller) systemCapture = null;
  }
}

async function startCapture(deviceId) {
  if (!deviceId) throw new Error("Offscreen capture requires the selected device id.");
  if (starting) return;
  starting = true;
  try {
  stopCapture();
  if (deviceId === callerAudio.deviceId) {
    void startSystemCapture();
    return;
  }
  const exact = {
    deviceId: { exact: deviceId },
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  try {
    captureStream = await navigator.mediaDevices.getUserMedia({
      audio: { ...exact, channelCount: { ideal: 1 }, sampleRate: { ideal: 16000 } },
    });
  } catch (error) {
    if (error?.name === "NotAllowedError" || error?.name === "NotFoundError") throw error;
    captureStream = await navigator.mediaDevices.getUserMedia({ audio: exact });
  }
  const track = captureStream.getAudioTracks()[0];
  if (!track || track.getSettings().deviceId !== deviceId) {
    stopCapture();
    throw new Error("Offscreen capture opened a different device. The default microphone was not used.");
  }
  track.addEventListener("ended", () => {
    stopCapture();
    postCapture({ type: "track-ended" });
  });
  const graph = await captureSelectedTrack(track, (frame) => {
    const byteLength = frame.pcm?.byteLength || 0;
    const level = pcmLevel(frame.pcm);
    postCapture({
      type: "pcm",
      b64: byteLength ? encodePcm(frame.pcm) : "",
      byteLength,
      level,
      inputFrames: frame.inputFrames,
      processCalls: frame.processCalls,
      lastQuantum: frame.lastQuantum,
      droppedFrames: frame.droppedFrames,
      packets: frame.packets,
      clock: frame.clock,
    });
  }, deviceId);
  if (!captureStream) {
    graph.stop();
    return;
  }
  captureGraph = graph;
  postCapture({
    type: "started",
    deviceId: graph.deviceId,
    label: graph.label,
    trackId: track.id,
    readyState: track.readyState,
  });
  } finally {
    starting = false;
  }
}

function onCaptureMessage(message) {
  if (message?.type === "start") {
    startCapture(message.deviceId).catch((error) => {
      stopCapture();
      postCapture({
        type: "speech",
        message: { type: "error", message: error.message },
        delivery: {},
        clock: null,
      });
    });
  } else if (message?.type === "stop") {
    stopCapture();
  } else if (message?.type === "play") {
    enqueueSpeech(message).catch((error) => {
      stopPlayback(false);
      postCapture({ type: "playback-error", id: message.id, message: error.message || "Speech playback failed." });
    });
  } else if (message?.type === "play-end") {
    enqueueFinish(message.id);
  } else if (message?.type === "stop-playback") {
    stopPlayback(true);
  }
}

connectCaptureBus();
