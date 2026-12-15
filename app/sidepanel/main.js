import {
  AUDIO_LEVEL,
  UI_CLEAR_CONVERSATION,
  UI_CONNECT_CHATGPT,
  UI_DISCONNECT_CHATGPT,
  UI_DEVICE_LOST,
  UI_PREPARE_BRIEFING,
  UI_GET_STATE,
  UI_SELECT_DEVICE,
  UI_SELECT_MONITOR,
  UI_SELECT_OUTPUT,
  UI_START_SESSION,
  UI_STOP_SESSION,
  UI_STOP_SPEAKING,
  UI_TEST_SPEAKER,
} from "./protocol.js";
import { connect as connectPort, helperToken, local } from "../bus.js";
import { createAssistantClient, helperHeaders } from "../modules/assistant-client.js";
import { chooseSpeaker, isVirtualCable, resolveListenSource, playbackDefaults } from "../modules/voice-session.js";
import { MIN_RESUME_CHARS, textFromResumeFile } from "../modules/resume-text.js";
import { PROMPT_LIMIT } from "../modules/answer-context.js";
import { callerAudio } from "../modules/caller-audio.js";

const ACTIVITY = {
  ended: ["Session finished", "Click Stop session to dismiss reminders."],
  idle: ["Ready to listen", "Waiting for your next question."],
  connecting: ["Connecting...", "Opening the selected microphone."],
  listening: ["Listening...", "Capturing your selected audio input."],
  finalizing: ["Finalizing transcript...", "Checking the words with the speech model."],
  generating: ["Generating...", "ChatGPT is preparing your answer."],
  speaking: ["Speaking...", "Playing the generated answer."],
  reconnecting: ["Reconnecting...", "Restoring the audio connection."],
  error: ["Error", "Listening is unavailable."],
};

const ACTIVE = new Set(["connecting", "listening", "finalizing", "generating", "speaking", "reconnecting"]);
const SETTINGS_KEY = "ethos-voice-settings";
const RESUME_KEY = "ethosResumeText";
const RESUME_NAME_KEY = "ethosResumeName";
const CONTEXT_KEY = "ethosInterviewContext";
const JOB_DESCRIPTION_KEY = "ethosJobDescription";
const PROMPT_KEY = "ethosPromptText";
const PROMPT_NAME_KEY = "ethosPromptName";

const shell = document.querySelector(".shell");
const deviceSelect = document.querySelector("#device");
const deviceName = document.querySelector("#device-name");
const deviceMeta = document.querySelector("#device-meta");
const outputSelect = document.querySelector("#output");
const outputName = document.querySelector("#output-name");
const outputMeta = document.querySelector("#output-meta");
const monitorSelect = document.querySelector("#monitor");
const testSpeakerButton = document.querySelector("#test-speaker");
const connectionLabel = document.querySelector("#connection-label");
const conversation = document.querySelector("#conversation");
const listenButton = document.querySelector("#toggle-session");
const listenLabel = document.querySelector("#listen-label");
const listenGlyph = document.querySelector("#listen-glyph");
const errorBanner = document.querySelector("#error-banner");
const errorText = document.querySelector("#error-text");
const retryButton = document.querySelector("#retry");
const activityLabel = document.querySelector("#activity-label");
const activityDetail = document.querySelector("#activity-detail");
const durationNode = document.querySelector("#duration");
const settings = document.querySelector("#settings");
const settingsButton = document.querySelector("#open-settings");
const waveBars = [...document.querySelectorAll("#wave span")];

const frogAvatar = new URL("../icons/icon-128.png", import.meta.url).href;
const micGlyph = '<rect x="9" y="3" width="6" height="11" rx="3"></rect><path d="M6 11a6 6 0 0 0 12 0M12 17v4"></path>';
const callerAvatar = new URL("../icons/caller-duck.png", import.meta.url).href;
const stopGlyph = '<rect x="7" y="7" width="10" height="10" rx="1.5"></rect>';

let port = null;
let state = emptyState();
let haveState = false;
let devices = [];
let outputs = [];
let settingsView = { theme: "system", autoScroll: true };
let userScrolledUp = false;
let pending = false;
let localChatNote = "";
let localError = "";
let missingDeviceId = "";
let needsPermission = true;
let durationTimer = 0;
let speakTimer = 0;
let reminderTimer = 0;

function updateEndReminder() {
  const notice = document.querySelector("#end-reminder");
  notice.hidden = !state.endNotice;
  if (!state.endNotice) {
    clearInterval(reminderTimer);
    reminderTimer = 0;
    document.title = "Speaking Frog";
    return;
  }
  if (reminderTimer) return;
  let count = 0;
  function remind() {
    count++;
    notice.textContent = `${state.endNotice} Click Stop session to dismiss. Reminder ${count}.`;
    document.title = "Speaking Frog — Stop session";
    playReminderTone().catch(() => {});
  }
  remind();
  reminderTimer = setInterval(remind, 15000);
}

async function playReminderTone() {
  const personal = outputs.find(device => device.deviceId === state.monitorOutputId && !isVirtualCable(device.label)) || chooseSpeaker(outputs);
  if (!personal || !AudioContext.prototype.setSinkId) return;
  const context = new AudioContext({ sinkId: personal.deviceId });
  try {
    await context.setSinkId(personal.deviceId);
    await context.resume();
    if (!state.endNotice) return;
    const tone = context.createOscillator();
    const gain = context.createGain();
    tone.connect(gain).connect(context.destination);
    const now = context.currentTime;
    tone.frequency.value = 660;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.4);
    const finished = new Promise(resolve => { tone.onended = resolve; });
    tone.start(now);
    tone.stop(now + 0.42);
    await finished;
  } finally {
    await context.close();
  }
}

function armSpeakTick() {
  const speaking = state.messages.some((message) => message.audioStatus === "playing" && message.speechDurationMs > 0);
  if (speaking && !speakTimer) speakTimer = setInterval(paintSpeaking, 80);
  if (!speaking && speakTimer) {
    clearInterval(speakTimer);
    speakTimer = 0;
  }
}

function paintSpeaking() {
  const message = [...state.messages].reverse().find((item) => item.role === "assistant" && item.audioStatus === "playing" && item.speechDurationMs > 0);
  if (!message) return;
  const paragraph = conversation.querySelector(`[data-id="${CSS.escape(message.id)}"] .speech`);
  if (!paragraph) {
    renderConversation();
    return;
  }
  const html = renderSpeech(
    message.content,
    Date.now() - message.speechStartedAt,
    message.speechDurationMs,
    message.speechCursor || 0,
    message.speechChunkChars || 0,
  );
  if (paragraph.innerHTML !== html) paragraph.innerHTML = html;
}

function emptyState() {
  return {
    sessionStatus: "idle",
    selectedDeviceId: null,
    selectedDeviceName: null,
    selectedOutputId: null,
    selectedOutputName: null,
    monitorOutputId: null,
    monitorOutputName: null,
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
    chatConnected: false,
    chatConnecting: false,
    chatNote: "",
  };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[character]));
}

function formatTime(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function formatDuration(startedAt) {
  if (!startedAt) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function selectedDevice() {
  return devices.find((device) => device.deviceId === deviceSelect.value) || null;
}

function selectedOutput() {
  return outputs.find((device) => device.deviceId === outputSelect.value) || null;
}

function post(message) {
  try { port?.postMessage(message); } catch { /* worker restarting */ }
}

function connect() {
  port = connectPort("voice-panel");
  port.onMessage.addListener((message) => {
    if (message?.type === AUDIO_LEVEL) {
      setLevel(message.level);
      return;
    }
    if (!message?.state) return;
    pending = false;
    state = message.state;
    if (state.sessionStatus === "listening" || state.sessionStatus === "connecting" || state.lastError) localError = "";
    render();
    if (!haveState) {
      // Saved devices are known now, so a missing choice can be filled in without overwriting one.
      haveState = true;
      refreshDevices(false);
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    window.setTimeout(connect, 400);
  });
  post({ type: UI_GET_STATE });
}

function setLevel(level) {
  const value = Math.max(0, Math.min(1, Number(level) || 0));
  waveBars.forEach((bar, index) => {
    const scale = 0.22 + value * (0.35 + index * 0.08);
    bar.style.transform = `scaleY(${Math.min(1, scale)})`;
  });
}

function renderDevices() {
  const signature = devices.map((device) => `${device.deviceId}\t${device.label}`).join("\n");
  if (deviceSelect.dataset.signature !== signature) {
    deviceSelect.dataset.signature = signature;
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = devices.length ? "Choose a microphone" : (needsPermission ? "Allow microphone access" : "No microphones found");
    const options = devices.map((device) => {
      const option = document.createElement("option");
      option.value = device.deviceId;
      option.textContent = device.label || "Microphone";
      return option;
    });
    deviceSelect.replaceChildren(placeholder, ...options);
  }
  const known = Boolean(state.selectedDeviceId) && devices.some((device) => device.deviceId === state.selectedDeviceId);
  deviceSelect.value = known ? state.selectedDeviceId : "";
  deviceSelect.disabled = ACTIVE.has(state.sessionStatus);
  const chosen = selectedDevice();
  deviceName.textContent = chosen?.label || (needsPermission ? "Allow microphone access" : "No microphone selected");
  const connected = state.isCapturing && state.openedDeviceId && state.openedDeviceId === state.selectedDeviceId;
  const cableMic = chosen && isVirtualCable(chosen.label);
  deviceMeta.textContent = state.sessionStatus === "error" && !connected
    ? "Disconnected"
    : (cableMic ? (connected ? "Transcribing system audio" : "Hears system audio") : (connected ? "Connected" : "Not capturing"));
  renderOutputs();
}

function renderOutputs() {
  const signature = outputs.map((device) => `${device.deviceId}\t${device.label}`).join("\n");
  if (outputSelect.dataset.signature !== signature) {
    outputSelect.dataset.signature = signature;
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = outputs.length ? "Choose a speaker" : (needsPermission ? "Allow microphone access" : "No speaker found");
    const options = outputs.map((device) => {
      const option = document.createElement("option");
      option.value = device.deviceId;
      option.textContent = device.label || "Speaker";
      return option;
    });
    outputSelect.replaceChildren(placeholder, ...options);
  }
  const known = Boolean(state.selectedOutputId) && outputs.some((device) => device.deviceId === state.selectedOutputId);
  outputSelect.value = known ? state.selectedOutputId : "";
  const chosen = selectedOutput();
  outputName.textContent = chosen?.label || state.selectedOutputName || (needsPermission ? "Allow microphone access" : "No speaker selected");
  const cable = chosen && isVirtualCable(chosen.label);
  outputMeta.textContent = !chosen
    ? "Choose where the answer is spoken"
    : (cable ? "Call app microphone must be CABLE Output" : "Only you hear this. The call cannot hear it.");
  outputMeta.classList.toggle("warn", Boolean(chosen) && !cable);
  renderMonitor(chosen);
  testSpeakerButton.disabled = !chosen || state.sessionStatus === "speaking" || state.sessionStatus === "generating";
}

function renderMonitor(speaker) {
  const choices = outputs.filter((device) => device.deviceId !== speaker?.deviceId);
  const signature = `${speaker?.deviceId || ""}\n${choices.map((device) => `${device.deviceId}\t${device.label}`).join("\n")}`;
  if (monitorSelect.dataset.signature !== signature) {
    monitorSelect.dataset.signature = signature;
    const off = document.createElement("option");
    off.value = "";
    off.textContent = "Off";
    const options = choices.map((device) => {
      const option = document.createElement("option");
      option.value = device.deviceId;
      option.textContent = device.label || "Speaker";
      return option;
    });
    monitorSelect.replaceChildren(off, ...options);
  }
  const known = Boolean(state.monitorOutputId) && choices.some((device) => device.deviceId === state.monitorOutputId);
  monitorSelect.value = known ? state.monitorOutputId : "";
}

function speechParts(text) {
  return String(text || "").match(/\S+|\s+/g) || [];
}

function spokenWordIndex(text, elapsedMs, durationMs) {
  const words = speechParts(text).filter((part) => /\S/.test(part));
  if (!words.length || !durationMs) return -1;
  const weights = words.map((word) => Math.max(1, word.replace(/[^\p{L}\p{N}]+/gu, "").length));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let cursor = Math.min(0.999, Math.max(0, elapsedMs / durationMs)) * total;
  for (let index = 0; index < weights.length; index += 1) {
    cursor -= weights[index];
    if (cursor < 0) return index;
  }
  return words.length - 1;
}

function renderSpeech(text, elapsedMs, durationMs, cursor = 0, chunkChars = 0) {
  const parts = speechParts(text);
  const end = chunkChars > 0 ? cursor + chunkChars : cursor;
  const chunkWords = [];
  let pos = 0;
  for (const part of parts) {
    const start = pos;
    pos += part.length;
    if (/\S/.test(part) && start >= cursor && start < end) chunkWords.push(part);
  }
  const active = spokenWordIndex(chunkWords.join(" "), elapsedMs, durationMs);
  let chunkIndex = 0;
  pos = 0;
  return parts.map((part) => {
    const start = pos;
    pos += part.length;
    if (!/\S/.test(part)) return escapeHtml(part);
    let mark = "upcoming";
    if (start < cursor) mark = "said";
    else if (start < end) {
      mark = chunkIndex === active ? "spoken" : (chunkIndex < active ? "said" : "upcoming");
      chunkIndex += 1;
    }
    return `<span class="word ${mark}">${escapeHtml(part)}</span>`;
  }).join("");
}

let copyFeedback = null;
let copyTimer;

conversation.addEventListener("click", async event => {
  if (event.target.closest(".wake-frog")) {
    if (listenButton.dataset.mode === "start") listenButton.click();
    return;
  }
  const button = event.target.closest(".copy-turn");
  if (!button) return;
  const id = button.closest("article").dataset.id;
  const message = state.messages.find(turn => turn.id === id);
  if (!message) return;
  let label = "Copied!";
  try {
    await navigator.clipboard.writeText(message.content);
  } catch {
    label = "Copy failed";
  }
  copyFeedback = { id, label };
  document.querySelector("#copy-status").textContent = label;
  renderConversation();
  clearTimeout(copyTimer);
  copyTimer = setTimeout(() => {
    copyFeedback = null;
    renderConversation();
  }, 1800);
});

function renderConversation() {
  const stick = settingsView.autoScroll && !userScrolledUp;
  const previous = conversation.scrollTop;
  const messages = state.messages.map((message) => {
    const spoken = message.role === "assistant";
    const playing = spoken && message.audioStatus === "playing" && message.speechDurationMs > 0;
    const body = playing
      ? renderSpeech(message.content, Date.now() - message.speechStartedAt, message.speechDurationMs, message.speechCursor || 0, message.speechChunkChars || 0)
      : escapeHtml(message.content || (spoken ? "…" : ""));
    return `
    <article class="message ${spoken ? "assistant" : "user"}" data-id="${escapeHtml(message.id)}">
      <span class="avatar" aria-hidden="true"><img src="${spoken ? frogAvatar : callerAvatar}" alt=""></span>
      <div class="bubble">
        <p class="meta"><span>${spoken ? "Speaking Frog" : "Caller"}</span><time datetime="${new Date(message.timestamp).toISOString()}">${formatTime(message.timestamp)}</time>${spoken ? "" : `<button type="button" class="copy-turn" aria-label="Copy caller message">${copyFeedback?.id === message.id ? copyFeedback.label : "Copy"}</button>`}</p>
        <p class="speech">${body}</p>
      </div>
    </article>`;
  }).join("");
  const live = state.currentInterimTranscript ? `
    <article class="message live" aria-live="polite">
      <span class="avatar" aria-hidden="true"><img src="${callerAvatar}" alt=""></span>
      <div class="bubble">
        <p class="meta"><span>Caller</span><span>Listening</span></p>
        <p>${escapeHtml(state.currentInterimTranscript)}</p>
      </div>
    </article>` : "";
  const empty = !state.messages.length && !state.currentInterimTranscript
    ? `<div class="empty">${state.sessionStatus === "idle" ? '<button class="pond wake-frog" type="button" aria-label="Start listening with Speaking Frog">' : '<div class="pond" aria-hidden="true">'}<img src="${frogAvatar}" alt=""><img src="${callerAvatar}" alt="">${state.sessionStatus === "idle" ? "</button>" : "</div>"}
        <h2>${state.isCapturing ? "All ears at the pond" : "Room for two on the lily pad"}</h2>
        <p>${state.isCapturing ? "Listening for the caller's first words..." : "Select Start listening to hear the caller. Your frog's replies appear here."}</p></div>`
    : "";
  // Keep completed turns in place so updates preserve text selection and keyboard focus.
  const template = document.createElement("template");
  template.innerHTML = empty + messages + live;
  const rows = Array.from(template.content.children);
  rows.forEach((row, index) => {
    const current = conversation.children[index];
    if (!current) conversation.append(row);
    else if (!current.isEqualNode(row)) {
      const focused = current.contains(document.activeElement) && document.activeElement.matches(".copy-turn");
      current.replaceWith(row);
      if (focused) row.querySelector(".copy-turn")?.focus({ preventScroll: true });
    }
  });
  while (conversation.children.length > rows.length) conversation.lastElementChild.remove();
  conversation.scrollTop = stick ? conversation.scrollHeight : previous;
  const transcriptLive = document.querySelector("#transcript-live");
  const announcement = state.currentInterimTranscript || state.messages.at(-1)?.content || "";
  if (transcriptLive && transcriptLive.dataset.value !== announcement) {
    transcriptLive.dataset.value = announcement;
    transcriptLive.textContent = announcement;
  }
}

const telegramForm = document.querySelector("#telegram-form");
let telegramBusy = false;

async function updateTelegram(save) {
  if (telegramBusy) return;
  telegramBusy = true;
  const { token, chatId } = telegramForm.elements;
  const status = telegramForm.querySelector("[role=status]");
  const submit = telegramForm.querySelector("button");
  submit.disabled = token.disabled = chatId.disabled = true;
  status.textContent = save ? "Saving..." : "Loading...";
  try {
    const response = await fetch("/api/settings/telegram", {
      method: save ? "POST" : "GET",
      headers: helperHeaders(await helperToken(), save),
      body: save ? JSON.stringify({ token: token.value, chatId: chatId.value }) : undefined,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || "Telegram settings are unavailable.");
    token.value = "";
    token.required = !result.configured;
    token.placeholder = result.configured ? "Saved token (enter one to replace)" : "Token from BotFather";
    chatId.value = result.chatId;
    status.textContent = save ? "Telegram settings saved." : "";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    submit.disabled = token.disabled = chatId.disabled = false;
    telegramBusy = false;
  }
}

telegramForm.addEventListener("submit", event => {
  event.preventDefault();
  updateTelegram(true);
});

function showView(view, focus = false) {
  for (const name of ["session", "audio", "context"]) {
    document.querySelector("#" + name + "-pane").hidden = name !== view;
  }
  settings.hidden = view !== "settings";
  if (!settings.hidden) {
    updateTelegram(false);
    delete document.querySelector("#answer-model").dataset.connected;
    refreshVoiceOptions();
  }
  settingsButton.setAttribute("aria-expanded", String(!settings.hidden));
  for (const button of document.querySelectorAll("[data-view]")) {
    if (button.dataset.view === view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  const title = document.querySelector("#view-title");
  title.textContent = { session: "Conversation", audio: "Audio", context: "Interview context", settings: "Settings" }[view];
  if (focus) title.focus();
}

function render() {
  const status = ACTIVITY[state.sessionStatus] ? state.sessionStatus : "idle";
  updateEndReminder();
  shell.dataset.status = status;
  const [label, detail] = ACTIVITY[status];
  activityLabel.textContent = label;
  const waitingForMore = status === "listening" && !state.currentInterimTranscript && state.messages.at(-1)?.role === "user";
  const localDetail = state.hostFallback && (status === "listening" || status === "finalizing")
    ? (status === "listening" && state.lastError ? state.lastError : "Listening with the built-in model. Pause when the question ends.")
    : detail;
  activityDetail.textContent = status === "error"
    ? (state.lastError || detail)
    : (waitingForMore ? "Waiting until they finish speaking." : (status === "speaking" && state.selectedOutputName ? `Playing through ${state.selectedOutputName}.` : localDetail));
  const hostUp = state.hostConnected || state.isCapturing;
  connectionLabel.textContent = status === "error" ? "Error" : (hostUp ? "Connected" : "Idle");
  const listening = status === "listening" || status === "finalizing";
  const starting = status === "connecting" || status === "reconnecting" || pending;
  listenButton.disabled = starting;
  const speaking = status === "speaking" || status === "generating";
  const canStop = listening || speaking || status === "ended";
  listenButton.dataset.mode = canStop ? "stop" : "start";
  listenButton.setAttribute("aria-pressed", listening || speaking ? "true" : "false");
  const actionLabel = starting ? (status === "reconnecting" ? "Reconnecting..." : "Starting...") : (speaking ? "Stop speaking" : (canStop ? "Stop session" : "Start listening"));
  listenLabel.textContent = actionLabel;
  listenButton.setAttribute("aria-label", actionLabel);
  listenGlyph.innerHTML = canStop ? stopGlyph : micGlyph;
  durationNode.textContent = state.startedAt && (listening || speaking || status === "connecting") ? formatDuration(state.startedAt) : "";
  const error = localError || state.lastError || "";
  errorBanner.hidden = !error;
  errorText.textContent = error || "";
  retryButton.hidden = !error || !state.selectedDeviceId;

  renderDevices();
  renderChat();
  renderBriefing();
  renderConversation();
  renderSettings();
  noteMissingDevice();
  document.querySelector("#wave").hidden = status !== "listening" && status !== "finalizing" && status !== "speaking";
  armSpeakTick();
  if (!listening && status !== "finalizing") setLevel(0);
  globalThis.__frogvoicePanel = () => ({
    ...state,
    messages: state.messages.map((message) => ({ ...message })),
    deviceIds: devices.map((device) => device.deviceId),
    deviceLabels: devices.map((device) => device.label),
    pending,
  });
}

function noteMissingDevice() {
  const id = state.selectedDeviceId;
  if (!id || devices.length === 0) return;
  if (devices.some((device) => device.deviceId === id)) {
    missingDeviceId = "";
    return;
  }
  if (missingDeviceId === id) {
    if (!state.isCapturing) localError = localError || "The selected audio device was disconnected. Choose another microphone.";
    return;
  }
  missingDeviceId = id;
  if (state.isCapturing || state.sessionStatus === "connecting" || state.sessionStatus === "reconnecting") {
    post({ type: UI_DEVICE_LOST, deviceId: id });
    return;
  }
  localError = localError || "The selected audio device was disconnected. Choose another microphone.";
  post({ type: UI_SELECT_DEVICE, deviceId: null, deviceName: null });
}

const BRIEFING_NOTES = {
  preparing: "Studying your resume and job description for the call…",
  ready: "Ready: your background is prepared for the call.",
  failed: "Could not prepare your background summary. Answers still use the full resume.",
};

function renderBriefing() {
  const note = document.querySelector("#briefing-note");
  if (!note) return;
  const missingJob = !document.querySelector("#job-description")?.value.trim();
  const text = [
    BRIEFING_NOTES[state.briefingStatus] || "",
    missingJob ? "Paste the job description so answers match the role and its industry." : "",
  ].filter(Boolean).join(" ");
  note.textContent = text;
  note.hidden = !text;
}

function renderChat() {
  const card = document.querySelector("#chat-card");
  const button = document.querySelector("#connect-chatgpt");
  const note = document.querySelector("#chat-note");
  card.hidden = state.chatConnected === true;
  const settingsAction = document.querySelector("#settings-chat-action");
  settingsAction.textContent = state.chatDisconnecting ? "Disconnecting…" : state.chatConnected ? "Disconnect ChatGPT" : "Connect ChatGPT";
  settingsAction.disabled = !haveState || Boolean(state.chatDisconnecting || state.chatConnecting);
  document.querySelector("#settings-chat-status").textContent = state.chatDisconnecting
    ? "Disconnecting this app from ChatGPT…"
    : (localChatNote || state.chatNote || (state.chatConnected ? "Connected to ChatGPT." : "ChatGPT is disconnected."));
  if (state.chatConnected) {
    localChatNote = "";
    return;
  }
  button.disabled = false;
  button.textContent = state.chatConnecting ? "Waiting for ChatGPT..." : "Connect ChatGPT";
  note.textContent = localChatNote || state.chatNote || "Connect the ChatGPT account that should answer.";
}

function renderSettings() {
  document.querySelector("#settings-test-voice").disabled = testSpeakerButton.disabled;
  const modelNode = document.querySelector("#answer-model");
  if (settings.hidden) {
    delete modelNode.dataset.connected;
  } else if (modelNode.dataset.connected !== String(Boolean(state.chatConnected))) {
    const connected = Boolean(state.chatConnected);
    modelNode.dataset.connected = String(connected);
    modelNode.textContent = connected ? "Checking available models…" : "Connect ChatGPT to see the model.";
    if (connected) {
      helperToken().then(token => createAssistantClient({ token }).ensureModel()).then(model => {
        if (state.chatConnected) modelNode.textContent = model;
      }).catch(() => {
        if (state.chatConnected) modelNode.textContent = "Model list unavailable.";
      });
    }
  }
  const chosen = selectedDevice();
  document.querySelector("#settings-device").textContent = chosen?.label || state.selectedDeviceName || "None";
  document.querySelector("#settings-output").textContent = selectedOutput()?.label || state.selectedOutputName || "None";
  const matched = state.openedDeviceId && state.openedDeviceId === state.selectedDeviceId;
  document.querySelector("#settings-connection").textContent = matched ? "Connected to the selected input" : "Not capturing";
  document.querySelector("#settings-match").textContent = state.openedDeviceId
    ? (matched ? "Matches the selected device" : "Does not match the selected device")
    : "Not opened";
  document.querySelector("#settings-host").textContent = state.hostConnected ? "Connected" : (state.hostFallback ? "Built-in transcription" : "Disconnected");
  document.querySelector("#settings-ai").textContent = String(state.aiRequests || 0);
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  for (const input of document.querySelectorAll('input[name="theme"]')) input.checked = input.value === theme;
}

const speechVoiceSelect = document.querySelector("#speaking-voice");
const speechSpeedSelect = document.querySelector("#speaking-speed");
speechSpeedSelect.addEventListener("change", () => {
  local.set({ ethosSpeechSpeed: Number(speechSpeedSelect.value) });
});
async function refreshVoiceOptions() {
  renderSettings();
  speechVoiceSelect.disabled = true;
  const note = document.querySelector("#voice-note");
  note.textContent = "Loading Windows voices…";
  try {
    const client = createAssistantClient({ token: await helperToken() });
    const voices = await client.listVoices();
    const { ethosSpeechVoice } = await local.get("ethosSpeechVoice");
    speechVoiceSelect.replaceChildren(new Option("Windows default", ""), ...voices.map(name => new Option(name, name)));
    speechVoiceSelect.value = voices.includes(ethosSpeechVoice) ? ethosSpeechVoice : "";
    note.textContent = ethosSpeechVoice && !voices.includes(ethosSpeechVoice) ? "The saved voice is unavailable. Using the Windows default." : "";
    speechVoiceSelect.disabled = false;
  } catch (error) {
    note.textContent = error.message;
  }
}
speechVoiceSelect.addEventListener("change", () => {
  local.set({ ethosSpeechVoice: speechVoiceSelect.value });
  document.querySelector("#voice-note").textContent = "";
});
document.querySelector("#settings-test-voice").addEventListener("click", () => testSpeakerButton.click());

async function loadSettings() {
  const stored = await local.get([SETTINGS_KEY, "ethosSpeechSpeed"]);
  if (Array.from(speechSpeedSelect.options).some(option => option.value === String(stored.ethosSpeechSpeed))) {
    speechSpeedSelect.value = String(stored.ethosSpeechSpeed);
  }
  const saved = stored?.[SETTINGS_KEY] || {};
  settingsView = {
    theme: ["system", "light", "dark"].includes(saved.theme) ? saved.theme : "system",
    autoScroll: saved.autoScroll !== false,
  };
  applyTheme(settingsView.theme);
  document.querySelector("#auto-scroll").checked = settingsView.autoScroll;
}

function saveSettings() {
  local.set({ [SETTINGS_KEY]: settingsView }).catch(() => {});
}

async function refreshDevices(requestPermission) {
  try {
    if (requestPermission && !state.isCapturing) {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
    }
    const listed = await navigator.mediaDevices.enumerateDevices();
    devices = listed.filter((device) => device.kind === "audioinput" && device.deviceId && device.deviceId !== "default" && device.deviceId !== "communications");
    devices.unshift(callerAudio);
    outputs = listed.filter((device) => device.kind === "audiooutput" && device.deviceId && device.deviceId !== "default" && device.deviceId !== "communications" && String(device.label || "").trim());
    if (haveState) {
      // Keep the saved choice (matched by id, or by name if the id changed); only fill in a missing one.
      const { speaker, monitor } = playbackDefaults(outputs, state);
      if (speaker && speaker.deviceId !== state.selectedOutputId) {
        state = { ...state, selectedOutputId: speaker.deviceId, selectedOutputName: speaker.label || "" };
        post({ type: UI_SELECT_OUTPUT, deviceId: speaker.deviceId, deviceName: speaker.label || "", manual: state.outputManual });
      }
      if ((monitor || !state.monitorManual) && (monitor?.deviceId || null) !== state.monitorOutputId) {
        post({ type: UI_SELECT_MONITOR, deviceId: monitor?.deviceId || null, deviceName: monitor?.label || "", manual: state.monitorManual });
      }
      const listen = resolveListenSource(devices, state);
      if (listen && (listen.deviceId !== state.selectedDeviceId || listen.label !== state.selectedDeviceName) && !ACTIVE.has(state.sessionStatus)) {
        state = { ...state, selectedDeviceId: listen.deviceId, selectedDeviceName: listen.label || "" };
        post({ type: UI_SELECT_DEVICE, deviceId: listen.deviceId, deviceName: listen.label || "" });
      }
    }
    needsPermission = devices.length === 0;
    if (requestPermission && !needsPermission) localError = "";
    render();
    return !needsPermission;
  } catch (error) {
    needsPermission = true;
    if (error?.name === "NotAllowedError" && requestPermission) {
      localError = "Allow microphone access in the prompt.";
    } else if (requestPermission) {
      localError = "The microphone list could not be refreshed.";
    }
    render();
    return false;
  }
}

async function startListening() {
  if (!selectedDevice()) await refreshDevices(false);
  if (!selectedDevice() && devices.length === 1) deviceSelect.value = devices[0].deviceId;
  const device = selectedDevice();
  if (!device) {
    showView("audio", true);
    localError = devices.length ? "Choose a microphone before listening." : (localError || "Allow microphone access, then choose an input.");
    render();
    return;
  }
  if (pending || ACTIVE.has(state.sessionStatus)) return;
  if (!port) {
    localError = "The assistant is reconnecting. Try again in a moment.";
    render();
    return;
  }
  pending = true;
  localError = "";
  render();
  post({ type: UI_SELECT_DEVICE, deviceId: device.deviceId, deviceName: device.label || "" });
  post({ type: UI_START_SESSION, deviceId: device.deviceId, deviceName: device.label || "" });
}

function stopListening() {
  pending = true;
  post({ type: UI_STOP_SESSION });
}

listenButton.addEventListener("click", () => {
  if (state.sessionStatus === "speaking" || state.sessionStatus === "generating") post({ type: UI_STOP_SPEAKING });
  else if (listenButton.dataset.mode === "stop") stopListening();
  else {
    showView("session");
    startListening();
  }
});
retryButton.addEventListener("click", startListening);
document.querySelector("#refresh-devices").addEventListener("click", () => refreshDevices(true));
document.querySelector("#settings-chat-action").addEventListener("click", () => {
  if (state.chatConnected) {
    localChatNote = "";
    post({ type: UI_DISCONNECT_CHATGPT });
  } else {
    openChatSignIn();
  }
});
document.querySelector("#connect-chatgpt").addEventListener("click", openChatSignIn);
function openChatSignIn() {
  if (state.chatConnected) return;
  localChatNote = "Finish sign-in in the window that just opened.";
  window.open("http://127.0.0.1:8765/connect-chatgpt.html", "frogvoiceChatSignIn", "width=480,height=720");
  renderChat();
}
for (const kind of ["resume", "prompt"]) {
  document.querySelector("#choose-" + kind).addEventListener("click", () => document.querySelector("#" + kind + "-file").click());
}
function showResume(name, length = 0) {
  const read = name ? ` (${length.toLocaleString()} characters read)` : "";
  document.querySelector("#resume-name").textContent = name ? `Current resume: ${name}${read}` : "No resume uploaded";
  document.querySelector("#choose-resume").textContent = name ? "Replace resume" : "Choose resume";
  // A resume saved before the stricter reader may hold almost nothing; say so before the call.
  document.querySelector("#resume-error").textContent = name && length < MIN_RESUME_CHARS
    ? "Almost no text was read from this resume, so answers cannot talk about your work. Upload it again as a .docx or .txt file."
    : "";
}
document.querySelector("#resume-file").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  const errorNote = document.querySelector("#resume-error");
  if (!file) return;
  errorNote.textContent = "";
  document.querySelector("#choose-resume").disabled = true;
  try {
    const text = await textFromResumeFile(file);
    await local.set({ [RESUME_KEY]: text, [RESUME_NAME_KEY]: file.name });
    showResume(file.name, text.length);
    requestBriefing(0);
  } catch (error) {
    errorNote.textContent = error.message || "That resume could not be read.";
  }
  event.target.value = "";
  document.querySelector("#choose-resume").disabled = false;
});
function showPrompt(name) {
  document.querySelector("#prompt-error").textContent = "";
  document.querySelector("#prompt-name").textContent = name ? `Using: ${name}` : "Default: default-prompt.txt";
  document.querySelector("#prompt-reset").hidden = !name;
}

document.querySelector("#prompt-file").addEventListener("change", async (event) => {
  const files = [...(event.target.files || [])];
  event.target.value = "";
  if (!files.length) return;
  const note = document.querySelector("#prompt-error");
  note.textContent = "";
  try {
    const parts = [];
    for (const file of files) {
      // TextDecoder already drops a leading byte-order mark.
      const text = new TextDecoder("utf-8").decode(await file.arrayBuffer()).replace(/\r\n?/g, "\n").trim();
      if (text) parts.push(text);
    }
    const prompt = parts.join("\n\n");
    if (!prompt) throw new Error("Those files had no text.");
    if (prompt.length > PROMPT_LIMIT) throw new Error(`The prompt is too long (${prompt.length} characters, limit ${PROMPT_LIMIT}).`);
    const name = files.map((file) => file.name).join(", ");
    await local.set({ [PROMPT_KEY]: prompt, [PROMPT_NAME_KEY]: name });
    showPrompt(name);
  } catch (error) {
    note.textContent = error.message || "That prompt could not be read.";
  }
});
document.querySelector("#prompt-reset").addEventListener("click", async () => {
  await local.set({ [PROMPT_KEY]: "", [PROMPT_NAME_KEY]: "" });
  showPrompt("");
});
testSpeakerButton.addEventListener("click", () => {
  localError = "";
  post({ type: UI_TEST_SPEAKER });
});
monitorSelect.addEventListener("change", () => {
  const device = outputs.find((item) => item.deviceId === monitorSelect.value) || null;
  state = { ...state, monitorOutputId: device?.deviceId || null, monitorOutputName: device?.label || null };
  post({ type: UI_SELECT_MONITOR, deviceId: device?.deviceId || null, deviceName: device?.label || null });
  render();
});
// The answer model studies the materials before the call; typing pauses before it starts again.
let briefingTimer = 0;
function requestBriefing(wait = 4000) {
  clearTimeout(briefingTimer);
  briefingTimer = setTimeout(() => post({ type: UI_PREPARE_BRIEFING }), wait);
}
document.querySelector("#job-description").addEventListener("input", (event) => {
  local.set({ [JOB_DESCRIPTION_KEY]: event.target.value });
  requestBriefing();
  renderBriefing();
});
document.querySelector("#interview-context").addEventListener("input", (event) => {
  local.set({ [CONTEXT_KEY]: event.target.value });
  requestBriefing();
});
outputSelect.addEventListener("change", () => {
  const device = selectedOutput();
  if (!device) return;
  state = { ...state, selectedOutputId: device.deviceId, selectedOutputName: device.label || "" };
  post({ type: UI_SELECT_OUTPUT, deviceId: device.deviceId, deviceName: device.label || "" });
  refreshDevices(false);
  render();
});
deviceSelect.addEventListener("change", () => {
  const device = selectedDevice();
  if (!device || deviceSelect.disabled) return;
  localError = "";
  missingDeviceId = "";
  post({ type: UI_SELECT_DEVICE, deviceId: device.deviceId, deviceName: device.label || "", manual: true });
  state = { ...state, selectedDeviceId: device.deviceId, selectedDeviceName: device.label || "" };
  render();
});
document.querySelector("#clear-conversation").addEventListener("click", () => post({ type: UI_CLEAR_CONVERSATION }));
let previousView = "session";
for (const button of document.querySelectorAll("[data-view]")) {
  button.addEventListener("click", () => showView(button.dataset.view, true));
}
function closeSettings() {
  showView(previousView);
  settingsButton.focus();
}
settingsButton.addEventListener("click", () => {
  if (!settings.hidden) return closeSettings();
  previousView = document.querySelector("[data-view][aria-current]")?.dataset.view || "session";
  showView("settings", true);
});
document.querySelector("#close-settings").addEventListener("click", closeSettings);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !settings.hidden) closeSettings();
});

for (const input of document.querySelectorAll('input[name="theme"]')) {
  input.addEventListener("change", () => {
    if (!input.checked) return;
    settingsView.theme = input.value;
    applyTheme(input.value);
    saveSettings();
  });
}
document.querySelector("#auto-scroll").addEventListener("change", (event) => {
  settingsView.autoScroll = event.target.checked;
  saveSettings();
  if (settingsView.autoScroll) {
    userScrolledUp = false;
    conversation.scrollTop = conversation.scrollHeight;
  }
});
conversation.addEventListener("scroll", () => {
  const gap = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight;
  userScrolledUp = gap > 48;
});
navigator.mediaDevices?.addEventListener("devicechange", () => refreshDevices(false));
durationTimer = window.setInterval(() => {
  if (!state.startedAt) return;
  durationNode.textContent = formatDuration(state.startedAt);
}, 1000);

loadSettings().then(async () => {
  const saved = await local.get([RESUME_KEY, RESUME_NAME_KEY, CONTEXT_KEY, JOB_DESCRIPTION_KEY, PROMPT_KEY, PROMPT_NAME_KEY]);
  document.querySelector("#job-description").value = saved[JOB_DESCRIPTION_KEY] || "";
  showResume(saved[RESUME_NAME_KEY], String(saved[RESUME_KEY] || "").length);
  const resumeLength = String(saved[RESUME_KEY] || "").trim().length;
  if (resumeLength < MIN_RESUME_CHARS) {
    localError = resumeLength
      ? "Your resume could not be read (almost no text came out). Open Interview context and upload it as a .docx or .txt file."
      : "No resume is loaded. Open Interview context and upload your resume so answers can talk about your work.";
    render();
  }
  renderBriefing();
  showPrompt(saved[PROMPT_KEY] ? (saved[PROMPT_NAME_KEY] || "uploaded prompt") : "");
  document.querySelector("#interview-context").value = "";
  if (saved[CONTEXT_KEY]) local.set({ [CONTEXT_KEY]: "" });
  refreshDevices(false);
}).catch(() => refreshDevices(false));
connect();
render();
globalThis.__frogvoicePanelPort = {
  postMessage(message) { post(message); },
};
void durationTimer;
