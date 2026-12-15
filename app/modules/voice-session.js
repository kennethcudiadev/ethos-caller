import { createTurnTracker } from "./speech-turns.js";
import { callerAudio } from "./caller-audio.js";

export function callerSaidGoodbye(text) {
  const line = String(text || "").trim().replace(/[’]/g, "'").replace(/[.!\s]+$/, "");
  return /(?:^|[.!]\s+|,\s+)(?:goodbye|bye(?: bye)?|that (?:concludes|wraps up) (?:our|this|the) (?:call|interview)|(?:the|this) (?:call|interview) (?:is (?:over|complete)|has ended))$/i.test(line);
}

export function isVirtualCable(label) {
  return /vb-audio|virtual cable|voicemeeter|\bcable\b/i.test(label || "");
}

export function chooseSpeaker(outputs) {
  const list = (outputs || []).filter((device) => device && device.deviceId && device.kind !== "audioinput" && String(device.label || "").trim());
  const speakers = list.filter((device) => !isVirtualCable(device.label));
  return speakers.find((device) => /headphone|headset|earbud/i.test(device.label || ""))
    || speakers.find((device) => /speaker/i.test(device.label || ""))
    || speakers[0]
    || null;
}

export function chooseCableSpeaker(outputs) {
  const cables = (outputs || []).filter((device) => device && device.deviceId && device.kind !== "audioinput" && isVirtualCable(device.label));
  // The main cable playback point is "CABLE Input"; some PCs rename it "Speakers". "CABLE In 16ch" is the last resort.
  return cables.find((device) => /^cable input\b/i.test(device.label || ""))
    || cables.find((device) => /^speakers\b/i.test(device.label || ""))
    || cables.find((device) => /cable in/i.test(device.label || "") && !/16\s*ch/i.test(device.label || ""))
    || cables[0]
    || null;
}

export function resolvePlaybackSink(outputs, sinkId, sinkLabel) {
  const list = (outputs || []).filter((device) => device && device.deviceId && device.kind !== "audioinput" && String(device.label || "").trim() && device.deviceId !== "default" && device.deviceId !== "communications");
  const requested = list.find((device) => (sinkId && device.deviceId === sinkId) || (sinkLabel && device.label === sinkLabel));
  return requested || chooseCableSpeaker(list) || chooseSpeaker(list);
}

export function chooseListenDevice(inputs) {
  const list = (inputs || []).filter((device) => device && device.deviceId && device.kind !== "audiooutput" && String(device.label || "").trim());
  return list.find((device) => isVirtualCable(device.label) && /output/i.test(device.label))
    || list.find((device) => isVirtualCable(device.label))
    || null;
}

export function matchListedDevice(devices, deviceId, deviceName) {
  const list = devices || [];
  return list.find((device) => deviceId && device.deviceId === deviceId)
    || list.find((device) => deviceName && device.label === deviceName)
    || null;
}

export function resolveListenSource(devices, state) {
  const saved = matchListedDevice(devices, state.selectedDeviceId, state.selectedDeviceName);
  const share = devices.find(device => device.deviceId === callerAudio.deviceId);
  if (share && !state.inputManual && (!saved || isVirtualCable(saved.label))) return share;
  return saved || share || chooseListenDevice(devices);
}

export function playbackDefaults(outputs, state) {
  const savedOutput = matchListedDevice(outputs, state.selectedOutputId, state.selectedOutputName);
  const speaker = (state.outputManual && savedOutput) || chooseCableSpeaker(outputs) || savedOutput || chooseSpeaker(outputs);
  const savedMonitor = matchListedDevice(outputs, state.monitorOutputId, state.monitorOutputName);
  const monitor = state.monitorManual ? savedMonitor : (isVirtualCable(speaker?.label) ? chooseSpeaker(outputs) : null);
  return { speaker, monitor };
}

export function canListenWithoutHost(message) {
  return /speech recognizer|speech host|not installed|could not start/i.test(String(message || ""));
}

export function friendlyError(message) {
  const text = String(message || "").replace(/\s+/g, " ").trim();
  if (!text) return "Something went wrong.";
  if (/different device|default microphone/i.test(text)) return "The selected microphone could not be opened. Choose another device and try again.";
  if (/selected audio device|choose another microphone/i.test(text)) return "The selected audio device was disconnected. Choose another microphone.";
  if (/audio connection ended/i.test(text)) return "The audio connection ended. Start listening to continue.";
  if (/did not connect|offscreen/i.test(text)) return "The offscreen audio document is unavailable.";
  if (/native messaging host|speech host|disconnected/i.test(text)) return "The speech host disconnected.";
  if (/device not found|requested device|NotFoundError|not found/i.test(text)) return "The selected audio device was disconnected.";
  if (/permission|NotAllowedError/i.test(text)) return "Microphone permission was denied.";
  if (/choose a microphone/i.test(text)) return "Choose a microphone before listening.";
  if (/failed to fetch|networkerror|load failed/i.test(text)) return "The helper connection was blocked. Reload the extension, then press Connect again.";
  if (text.length > 180 || /at |\.js:\d+|stack/i.test(text)) return "Listening could not start.";
  return text;
}

export function chatNeedsConnect(message) {
  const text = String(message || "");
  if (/playback|microphone|audio device|speaker|offscreen|speech host/i.test(text)) return false;
  // A dropped or failed answer is retried on the next question; only sign-in and plan problems need Connect.
  if (/could not check plan usage|try again later|temporarily|took too long|stopped in the middle|did not start an answer|did not finish|request failed|stream ended/i.test(text)) return false;
  return /reauth|sign in again|session is no longer|connect chatgpt|connect your chatgpt|not signed in|unauthorized|plan usage|plan permission|authorization was declined|registration was rejected|did not accept the signed-in|no chatgpt model|usage limit|pair the extension/i.test(text);
}

function copyMessage(message) {
  const role = message.role === "assistant" ? "assistant" : "user";
  return {
    id: message.id,
    role,
    content: message.content,
    timestamp: message.timestamp,
    status: message.status === "partial" ? "partial" : role === "assistant" ? "complete" : "final",
    audioStatus: message.audioStatus || "idle",
    speechStartedAt: Number(message.speechStartedAt) || 0,
    speechDurationMs: Number(message.speechDurationMs) || 0,
    speechCursor: Number(message.speechCursor) || 0,
    speechChunkChars: Number(message.speechChunkChars) || 0,
  };
}

export function createVoiceSession() {
  const turns = createTurnTracker();
  const state = {
    sessionStatus: "idle",
    endNotice: "",
    selectedDeviceId: null,
    selectedDeviceName: null,
    inputManual: false,
    selectedOutputId: null,
    selectedOutputName: null,
    monitorOutputId: null,
    monitorOutputName: null,
    outputManual: false,
    monitorManual: false,
    openedDeviceId: null,
    isCapturing: false,
    isRecognizing: false,
    currentInterimTranscript: "",
    messages: [],
    lastError: null,
    startedAt: null,
    level: 0,
    hostConnected: false,
    aiRequests: 0,
    suppressInput: false,
    chatConnected: false,
    chatConnecting: false,
    chatNote: "",
    hostFallback: false,
    briefingStatus: "none",
  };

  function snapshot() {
    return {
      sessionStatus: state.sessionStatus,
      endNotice: state.endNotice,
      selectedDeviceId: state.selectedDeviceId,
      selectedDeviceName: state.selectedDeviceName,
      inputManual: state.inputManual,
      selectedOutputId: state.selectedOutputId,
      selectedOutputName: state.selectedOutputName,
      monitorOutputId: state.monitorOutputId,
      monitorOutputName: state.monitorOutputName,
      outputManual: state.outputManual,
      monitorManual: state.monitorManual,
      openedDeviceId: state.openedDeviceId,
      isCapturing: state.isCapturing,
      isRecognizing: state.isRecognizing,
      currentInterimTranscript: state.currentInterimTranscript,
      messages: state.messages.map(copyMessage),
      lastError: state.lastError,
      startedAt: state.startedAt,
      level: state.level,
      hostConnected: state.hostConnected,
      aiRequests: state.aiRequests,
      suppressInput: state.suppressInput,
      chatConnected: state.chatConnected,
      chatConnecting: state.chatConnecting,
      chatNote: state.chatNote,
      hostFallback: state.hostFallback,
      briefingStatus: state.briefingStatus,
    };
  }

  return {
    state,
    snapshot,
    selectDevice(deviceId, deviceName, manual = state.inputManual) {
      if (state.isCapturing || state.sessionStatus === "connecting" || state.sessionStatus === "reconnecting") return false;
      state.selectedDeviceId = deviceId || null;
      state.selectedDeviceName = deviceName || null;
      state.inputManual = Boolean(deviceId && manual);
      return true;
    },
    setChat({ connected = false, connecting = false, note = "" } = {}) {
      state.chatConnected = connected === true;
      state.chatConnecting = connecting === true;
      state.chatNote = String(note || "");
    },
    setBriefing(status) {
      state.briefingStatus = ["preparing", "ready", "failed"].includes(status) ? status : "none";
    },
    selectOutput(deviceId, deviceName, manual = true) {
      state.outputManual = manual;
      state.selectedOutputId = deviceId || null;
      state.selectedOutputName = deviceName || null;
      return true;
    },
    selectMonitor(deviceId, deviceName, manual = true) {
      state.monitorManual = manual;
      state.monitorOutputId = deviceId || null;
      state.monitorOutputName = deviceName || null;
      return true;
    },
    markConnecting() {
      state.sessionStatus = "connecting";
      state.lastError = null;
      state.isCapturing = false;
      state.isRecognizing = false;
      state.currentInterimTranscript = "";
      state.level = 0;
      state.hostConnected = false;
      state.hostFallback = false;
    },
    useLocalTranscription() {
      state.hostFallback = true;
      state.hostConnected = false;
      state.lastError = null;
      if (state.isCapturing) {
        state.sessionStatus = "listening";
        state.isRecognizing = true;
        state.suppressInput = false;
      }
    },
    markHost(connected) {
      state.hostConnected = connected === true;
    },
    markReconnecting() {
      state.sessionStatus = "reconnecting";
      state.isRecognizing = false;
      state.hostConnected = false;
      state.currentInterimTranscript = "";
    },
    markFinalizing() {
      if (state.sessionStatus === "listening" && state.currentInterimTranscript) state.sessionStatus = "finalizing";
    },
    resumeListening() {
      if (!state.isCapturing || state.sessionStatus !== "reconnecting") return false;
      state.sessionStatus = "listening";
      state.isRecognizing = true;
      state.hostConnected = true;
      return true;
    },
    confirmCapture(deviceId, label) {
      if (!deviceId || deviceId !== state.selectedDeviceId) {
        state.sessionStatus = "error";
        state.lastError = "The selected microphone could not be opened. Choose another device and try again.";
        state.isCapturing = false;
        state.isRecognizing = false;
        state.openedDeviceId = null;
        return { ok: false };
      }
      state.openedDeviceId = deviceId;
      state.isCapturing = true;
      state.isRecognizing = true;
      state.hostConnected = !state.hostFallback;
      state.sessionStatus = "listening";
      state.startedAt = state.startedAt || Date.now();
      state.lastError = null;
      if (label) state.selectedDeviceName = label;
      return { ok: true };
    },
    dropPlaceholderQuestion() {
      const last = state.messages[state.messages.length - 1];
      if (last?.role === "user" && last.content === "…") state.messages.pop();
      state.suppressInput = false;
      state.currentInterimTranscript = "";
      if (state.isCapturing) {
        state.sessionStatus = "listening";
        state.isRecognizing = true;
      }
    },
    noteListenMiss(message) {
      const text = String(message || "");
      state.lastError = /failed to fetch|helper|network/i.test(text)
        ? "The local helper is not running. Close Speaking Frog and open it again."
        : /whisper|model|transcri/i.test(text)
          ? "Built-in transcription is unavailable on this PC."
          : "Nothing was heard clearly. Pause after the question.";
      state.suppressInput = false;
      state.currentInterimTranscript = "";
      if (state.isCapturing) {
        state.sessionStatus = "listening";
        state.isRecognizing = true;
      }
    },
    noteHypothesis(text) {
      if (state.suppressInput) return;
      const next = String(text || "").trim();
      if (!next) return;
      state.currentInterimTranscript = next;
      if (state.isCapturing && (state.sessionStatus === "listening" || state.sessionStatus === "finalizing" || state.sessionStatus === "reconnecting")) {
        state.sessionStatus = "listening";
      }
    },
    noteRecognized(message) {
      if (state.suppressInput) return { kind: "suppressed" };
      const decision = turns.observe(message);
      state.currentInterimTranscript = "";
      if (decision.kind === "turn") {
        state.messages.push({
          id: crypto.randomUUID(),
          role: "user",
          content: decision.text,
          timestamp: Date.now(),
          status: "final",
        });
      }
      if (state.isCapturing && state.sessionStatus !== "generating" && state.sessionStatus !== "speaking") {
        state.sessionStatus = "listening";
      }
      return decision;
    },
    replaceOpenQuestion(text) {
      const content = String(text || "").replace(/\s+/g, " ").trim();
      if (!content) return false;
      while (state.messages.length && state.messages[state.messages.length - 1].role === "user") state.messages.pop();
      state.messages.push({
        id: crypto.randomUUID(),
        role: "user",
        content,
        timestamp: Date.now(),
        status: "final",
      });
      state.currentInterimTranscript = "";
      if (state.isCapturing && state.sessionStatus !== "generating" && state.sessionStatus !== "speaking") {
        state.sessionStatus = "listening";
      }
      return true;
    },
    holdInput() {
      state.suppressInput = true;
      state.currentInterimTranscript = "";
    },
    beginTranscript() {
      state.suppressInput = true;
      state.currentInterimTranscript = "";
      state.sessionStatus = "finalizing";
    },
    replaceLatestUser(content) {
      const text = String(content || "").replace(/\s+/g, " ").trim();
      if (!text) return false;
      const message = [...state.messages].reverse().find((item) => item.role === "user");
      if (!message) return false;
      message.content = text;
      message.status = "final";
      return true;
    },
    startReply() {
      state.suppressInput = true;
      state.currentInterimTranscript = "";
      state.sessionStatus = "generating";
      state.aiRequests += 1;
      state.lastError = null;
      const message = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: "",
        timestamp: Date.now(),
        status: "partial",
        audioStatus: "idle",
        speechCursor: 0,
        speechChunkChars: 0,
      };
      state.messages.push(message);
      return message.id;
    },
    appendReply(id, content) {
      const message = state.messages.find((item) => item.id === id);
      if (message) message.content = content;
    },
    finishReply(id) {
      const message = state.messages.find((item) => item.id === id);
      if (!message) return "";
      message.content = String(message.content || "").trim();
      message.status = "complete";
      return message.content;
    },
    startSpeaking(id) {
      state.sessionStatus = "speaking";
      state.suppressInput = true;
      const message = state.messages.find((item) => item.id === id);
      if (message) {
        message.audioStatus = "playing";
        message.speechStartedAt = 0;
        message.speechDurationMs = 0;
      }
    },
    noteSpeechChunk(id, charStart, charLength, durationSeconds) {
      const message = state.messages.find((item) => item.id === id);
      if (!message) return;
      state.sessionStatus = "speaking";
      state.suppressInput = true;
      message.audioStatus = "playing";
      message.speechCursor = Math.max(0, Number(charStart) || 0);
      message.speechChunkChars = Math.max(0, Number(charLength) || 0);
      message.speechStartedAt = Date.now();
      message.speechDurationMs = Math.round(Math.max(0.2, Number(durationSeconds) || 0) * 1000);
    },
    noteSpeechClock(id, durationSeconds) {
      this.noteSpeechChunk(id, 0, 0, durationSeconds);
    },
    finishSpeaking(id) {
      const message = state.messages.find((item) => item.id === id) || state.messages[state.messages.length - 1];
      if (message?.role === "assistant" && !String(message.content || "").trim()) {
        state.messages.pop();
      } else if (message?.role === "assistant") {
        message.audioStatus = "completed";
        message.status = "complete";
      }
      state.suppressInput = false;
      state.currentInterimTranscript = "";
      if (state.isCapturing) {
        state.sessionStatus = "listening";
        state.isRecognizing = true;
        if (!state.hostFallback) state.hostConnected = true;
      } else if (state.sessionStatus === "speaking" || state.sessionStatus === "generating") {
        state.sessionStatus = "idle";
      }
    },
    replyFailed(message) {
      const text = friendlyError(message);
      state.lastError = text;
      state.suppressInput = false;
      state.currentInterimTranscript = "";
      const last = state.messages[state.messages.length - 1];
      if (last?.role === "assistant" && !String(last.content || "").trim()) state.messages.pop();
      if (state.isCapturing) {
        state.sessionStatus = "listening";
        state.isRecognizing = true;
      } else {
        state.sessionStatus = "error";
      }
    },
    noteLevel(level) {
      const value = Number(level);
      state.level = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
    },
    fail(message) {
      state.sessionStatus = "error";
      state.lastError = friendlyError(message);
      state.isCapturing = false;
      state.isRecognizing = false;
      state.hostConnected = false;
      state.currentInterimTranscript = "";
      state.level = 0;
      state.openedDeviceId = null;
    },
    stop(endNotice = "") {
      state.endNotice = endNotice;
      state.sessionStatus = endNotice ? "ended" : "idle";
      state.isCapturing = false;
      state.isRecognizing = false;
      state.hostConnected = false;
      state.currentInterimTranscript = "";
      state.level = 0;
      state.openedDeviceId = null;
      state.hostFallback = false;
      state.startedAt = null;
      state.lastError = null;
      state.suppressInput = false;
      if (!endNotice) state.messages = [];
    },
    clearConversation() {
      state.messages = [];
      state.currentInterimTranscript = "";
    },
    restore(saved, options = {}) {
      const messages = options.interrupted && Array.isArray(saved?.messages) ? saved.messages : [];
      state.messages = messages.filter((item) => item && (item.role === "user" || item.role === "assistant") && typeof item.content === "string" && item.id).map(copyMessage);
      state.selectedDeviceId = saved?.selectedDeviceId || null;
      state.selectedDeviceName = saved?.selectedDeviceName || null;
      state.inputManual = saved?.inputManual === true;
      state.selectedOutputId = saved?.selectedOutputId || null;
      state.selectedOutputName = saved?.selectedOutputName || null;
      state.monitorOutputId = saved?.monitorOutputId || null;
      state.monitorOutputName = saved?.monitorOutputName || null;
      state.outputManual = saved?.outputManual === true;
      state.monitorManual = saved?.monitorManual ?? Boolean(state.monitorOutputId);
      state.aiRequests = 0;
      if (options.interrupted) {
        state.sessionStatus = "error";
        state.lastError = "The audio connection ended. Start listening to continue.";
        state.isCapturing = false;
        state.isRecognizing = false;
      }
    },
  };
}
