import { helperToken, local, onConnect, onProfile, session } from "./bus.js";
import { buildVoiceInstructions, isHypotheticalAnswer, isOperatorAside, nextSpokenChunk, presenceReply, readyToSpeak, shapeSpokenAnswer } from "./modules/answer-context.js";
import { callerAudio } from "./modules/caller-audio.js";
import { createAssistantClient, helperHeaders, loadDefaultPrompt } from "./modules/assistant-client.js";
import { createNativeSpeechForwarder, encodePcm } from "./modules/windows-speech.js";
import { wavFromFrames } from "./modules/utterance-wav.js";
import { callerSaidGoodbye, canListenWithoutHost, chatNeedsConnect, createVoiceSession, friendlyError } from "./modules/voice-session.js";
import {
  AUDIO_LEVEL,
  CAPTURE_ERROR,
  NATIVE_HOST_CONNECTED,
  NATIVE_HOST_DISCONNECTED,
  SESSION_ERROR,
  SESSION_SNAPSHOT,
  SESSION_STATUS_CHANGED,
  TRANSCRIPT_FINAL,
  TRANSCRIPT_INTERIM,
  UI_CLEAR_CONVERSATION,
  UI_CONNECT_CHATGPT,
  UI_DISCONNECT_CHATGPT,
  UI_DEVICE_LOST,
  UI_GET_STATE,
  UI_SELECT_DEVICE,
  UI_SELECT_MONITOR,
  UI_SELECT_OUTPUT,
  UI_START_SESSION,
  UI_STOP_SESSION,
  UI_STOP_SPEAKING,
  UI_TEST_SPEAKER,
} from "./sidepanel/protocol.js";

const voice = createVoiceSession();
const panelPorts = new Set();

let capturePort = null;
let forwarder = null;
let panelOwned = false;
let userStop = false;
let startLock = false;
let suppressRecover = false;
let recovering = false;
let recoverAttempts = 0;
let finalizingTimer = 0;
let questionTimer = 0;
let pendingQuestion = "";
const QUESTION_PAUSE_MS = 2500;
const LOCAL_PLACEHOLDER = "…";
const LOCAL_SPEECH_LEVEL = 0.04;
let replyLock = false;
let localListen = false;
let localHeard = false;
let localBusy = false;
let localSilenceTimer = 0;
const utteranceFrames = [];
let utteranceBytes = 0;
const MAX_UTTERANCE_BYTES = 16000 * 2 * 30;

function rememberUtterance(b64, byteLength, level) {
  if (suppressAudio || !b64) return;
  const size = Number(byteLength) || 0;
  if (!size) return;
  utteranceFrames.push({ b64, byteLength: size, level: Number(level) || 0 });
  utteranceBytes += size;
  while (utteranceBytes > MAX_UTTERANCE_BYTES && utteranceFrames.length > 1) {
    utteranceBytes -= utteranceFrames.shift().byteLength;
  }
}

function clearUtterance() {
  utteranceFrames.length = 0;
  utteranceBytes = 0;
}

function decodeBase64(value) {
  const binary = atob(value || "");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function takeUtteranceWav() {
  const frames = utteranceFrames.splice(0, utteranceFrames.length);
  utteranceBytes = 0;
  return wavFromFrames(frames.map((frame) => ({ pcm: decodeBase64(frame.b64), level: frame.level })));
}
let suppressAudio = false;
let replyAbort = null;
let playbackWaiter = null;
const CHAT_PROFILE_KEY = "ethosChatProfileId";
const RESUME_KEY = "ethosResumeText";
const CONTEXT_KEY = "ethosInterviewContext";
const JOB_DESCRIPTION_KEY = "ethosJobDescription";
const PROMPT_KEY = "ethosPromptText";
const DEVICES_KEY = "ethosDevices";
// A failed startup read can be retried when the first answer needs it.
loadDefaultPrompt().catch(() => {});
let disconnecting = false;

function saveProfile(profileId) {
  if (!disconnecting) local.set({ [CHAT_PROFILE_KEY]: profileId }).then(refreshAccount);
}
onProfile(saveProfile);

const restored = Promise.all([session.get("ethosVoice"), local.get(DEVICES_KEY)]).then(([data, stored]) => {
  // Device choices live in local storage so they survive closing the app.
  const devices = stored?.[DEVICES_KEY] || {};
  const saved = data?.ethosVoice;
  voice.restore({ ...devices, ...(saved || {}) }, { interrupted: saved?.active === true });
}).catch(() => {});

function persist() {
  const view = voice.snapshot();
  const active = view.isCapturing || view.sessionStatus === "connecting" || view.sessionStatus === "reconnecting" || view.sessionStatus === "finalizing";
  const devices = {
    selectedDeviceId: view.selectedDeviceId,
    selectedDeviceName: view.selectedDeviceName,
    inputManual: view.inputManual,
    selectedOutputId: view.selectedOutputId,
    selectedOutputName: view.selectedOutputName,
    monitorOutputId: view.monitorOutputId,
    monitorOutputName: view.monitorOutputName,
    outputManual: view.outputManual,
    monitorManual: view.monitorManual,
  };
  local.set({ [DEVICES_KEY]: devices }).catch(() => {});
  session.set({ ethosVoice: { messages: view.messages, ...devices, active } }).catch(() => {});
}

function broadcast(type) {
  const packet = { type, state: { ...voice.snapshot(), chatDisconnecting: disconnecting } };
  for (const port of panelPorts) {
    try { port.postMessage(packet); } catch { /* panel closed */ }
  }
}

function clearQuestionTimer() {
  clearTimeout(questionTimer);
  questionTimer = 0;
}

function clearLocalSilence() {
  clearTimeout(localSilenceTimer);
  localSilenceTimer = 0;
}

function enableLocalListen() {
  localListen = true;
  clearLocalSilence();
  localHeard = false;
  forwarder?.stop();
  forwarder = null;
  const capturing = voice.state.isCapturing;
  voice.useLocalTranscription();
  if (!capturing && capturePort && voice.state.selectedDeviceId && (voice.state.sessionStatus === "connecting" || voice.state.sessionStatus === "reconnecting")) {
    capturePort.postMessage({ type: "start", deviceId: voice.state.selectedDeviceId });
  }
  broadcast(SESSION_STATUS_CHANGED);
  persist();
}

function noteLocalLevel(level) {
  if (!localListen || localBusy || suppressAudio || voice.state.suppressInput || userStop || !voice.state.isCapturing) return;
  if (level >= LOCAL_SPEECH_LEVEL) {
    localHeard = true;
    clearLocalSilence();
    if (voice.state.lastError) {
      voice.state.lastError = null;
      broadcast(SESSION_STATUS_CHANGED);
    }
    return;
  }
  if (!localHeard || localSilenceTimer) return;
  localSilenceTimer = setTimeout(() => {
    localSilenceTimer = 0;
    finishLocalTurn();
  }, QUESTION_PAUSE_MS);
}

function finishLocalTurn() {
  if (!localListen || localBusy || userStop || voice.state.suppressInput || replyLock) return;
  localHeard = false;
  clearLocalSilence();
  if (utteranceBytes < 16000 * 2 * 0.4) {
    clearUtterance();
    return;
  }
  localBusy = true;
  voice.replaceOpenQuestion(LOCAL_PLACEHOLDER);
  refineTurn(LOCAL_PLACEHOLDER).finally(() => {
    localBusy = false;
  });
}

function scheduleAnswer() {
  clearQuestionTimer();
  questionTimer = setTimeout(() => {
    questionTimer = 0;
    const text = pendingQuestion.trim();
    pendingQuestion = "";
    if (!text || userStop || !voice.state.isCapturing || voice.state.suppressInput) return;
    voice.holdInput();
    broadcast(TRANSCRIPT_FINAL);
    persist();
    refineTurn(text);
  }, QUESTION_PAUSE_MS);
}

function armFinalizing() {
  clearTimeout(finalizingTimer);
  finalizingTimer = setTimeout(() => {
    voice.markFinalizing();
    if (voice.state.sessionStatus === "finalizing") {
      broadcast(SESSION_STATUS_CHANGED);
      persist();
    }
    if (pendingQuestion && !questionTimer && !voice.state.suppressInput && !userStop) scheduleAnswer();
  }, 450);
}

function applyPanelHost(message) {
  if (!message || userStop) return;
  if (message.type === "hypothesis") {
    if (voice.state.suppressInput) return;
    const heard = String(message.text || "").trim();
    if (!heard) return;
    voice.noteHypothesis(heard);
    if (pendingQuestion) clearQuestionTimer();
    armFinalizing();
    broadcast(TRANSCRIPT_INTERIM);
    return;
  }
  if (message.type === "recognized") {
    clearTimeout(finalizingTimer);
    const decision = voice.noteRecognized(message);
    if (decision.kind === "turn") {
      pendingQuestion = pendingQuestion ? `${pendingQuestion} ${decision.text}` : decision.text;
      voice.replaceOpenQuestion(pendingQuestion);
      scheduleAnswer();
      broadcast(TRANSCRIPT_FINAL);
      persist();
      return;
    }
    broadcast(SESSION_STATUS_CHANGED);
    return;
  }
  if (message.type === "disconnected") {
    if (startLock || localListen) return;
    voice.markHost(false);
    broadcast(NATIVE_HOST_DISCONNECTED);
    recoverHost();
    return;
  }
  if (message.type === "error") {
    clearTimeout(finalizingTimer);
    if (startLock) return;
    forwarder?.stop();
    forwarder = null;
    if (panelOwned && canListenWithoutHost(message.message)) {
      enableLocalListen();
      return;
    }
    try { capturePort?.postMessage({ type: "stop" }); } catch { /* offscreen already closed */ }
    voice.fail(message.message);
    broadcast(SESSION_ERROR);
    persist();
    return;
  }
  if (message.type === "completed" && message.error && voice.state.isCapturing) {
    voice.markReconnecting();
    broadcast(SESSION_STATUS_CHANGED);
    setTimeout(() => {
      if (voice.resumeListening()) broadcast(SESSION_STATUS_CHANGED);
    }, 700);
  }
}

function handleHostMessage(message) {
  if (panelOwned) applyPanelHost(message);
}

async function beginForwarder() {
  forwarder?.stop();
  const next = createNativeSpeechForwarder({ onEvent: (message) => handleHostMessage(message) });
  forwarder = next;
  await next.start();
  if (forwarder !== next) return;
  if (panelOwned) {
    voice.markHost(true);
    broadcast(NATIVE_HOST_CONNECTED);
  }
}

function waitForCapturePort() {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (capturePort) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > 4000) {
        clearInterval(timer);
        reject(new Error("The offscreen capture document did not connect."));
      }
    }, 50);
  });
}

async function recoverHost() {
  if (suppressRecover || startLock || recovering || userStop || !panelOwned || !voice.state.selectedDeviceId) return;
  if (voice.state.selectedDeviceId === callerAudio.deviceId && voice.state.isCapturing) {
    enableLocalListen();
    return;
  }
  if (recoverAttempts >= 1) {
    if (voice.state.isCapturing || capturePort) enableLocalListen();
    else {
      voice.fail("The speech host disconnected.");
      broadcast(NATIVE_HOST_DISCONNECTED);
      persist();
    }
    return;
  }
  recovering = true;
  recoverAttempts += 1;
  const deviceId = voice.state.selectedDeviceId;
  voice.markReconnecting();
  broadcast(SESSION_STATUS_CHANGED);
  try {
    forwarder = null;
    try { capturePort?.postMessage({ type: "stop" }); } catch { /* offscreen already closed */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (userStop) return;
    await waitForCapturePort();
    await beginForwarder();
    capturePort?.postMessage({ type: "start", deviceId });
  } catch (error) {
    if (!userStop && !/offscreen|did not connect|permission|microphone/i.test(error?.message || "")) {
      enableLocalListen();
      return;
    }
    voice.fail(friendlyError(error.message));
    broadcast(SESSION_ERROR);
    persist();
  } finally {
    recovering = false;
  }
}

async function startPanelSession(deviceId, deviceName) {
  if (!deviceId) {
    voice.fail("Choose a microphone before listening.");
    broadcast(SESSION_ERROR);
    return;
  }
  if (startLock || recovering || voice.state.isCapturing || voice.state.sessionStatus === "connecting" || voice.state.sessionStatus === "reconnecting") {
    broadcast(SESSION_SNAPSHOT);
    return;
  }
  startLock = true;
  suppressRecover = true;
  userStop = false;
  localListen = false;
  localHeard = false;
  localBusy = false;
  clearLocalSilence();
  clearQuestionTimer();
  pendingQuestion = "";
  clearUtterance();
  recoverAttempts = 0;
  panelOwned = true;
  voice.selectDevice(deviceId, deviceName);
  voice.markConnecting();
  broadcast(SESSION_STATUS_CHANGED);
  persist();
  try {
    await waitForCapturePort();
    try {
      await beginForwarder();
    } catch (error) {
      forwarder?.stop();
      forwarder = null;
      if (userStop) throw error;
      localListen = true;
      voice.useLocalTranscription();
    }
    if (userStop) return;
    capturePort?.postMessage({ type: "start", deviceId });
  } catch (error) {
    forwarder?.stop();
    forwarder = null;
    try { capturePort?.postMessage({ type: "stop" }); } catch { /* offscreen already closed */ }
    voice.fail(friendlyError(error.message));
    broadcast(CAPTURE_ERROR);
    persist();
  } finally {
    suppressRecover = false;
    startLock = false;
  }
}

async function readChatStatus() {
  const client = createAssistantClient({ token: await helperToken() });
  return client.status();
}

async function refreshAccount() {
  if (disconnecting) return;
  const generation = connectGeneration;
  const connecting = voice.state.chatConnecting;
  try {
    let status;
    try {
      status = await readChatStatus();
    } catch (error) {
      if (!/unauthorized|pair|helper/i.test(error.message || "")) throw error;
      await helperToken(true);
      status = await readChatStatus();
    }
    const saved = await local.get(CHAT_PROFILE_KEY);
    if (generation !== connectGeneration) return;
    let profileId = saved[CHAT_PROFILE_KEY] || "";
    if (!profileId && status.signedIn && status.remembered && status.profileId) {
      profileId = status.profileId;
      await local.set({ [CHAT_PROFILE_KEY]: profileId });
    }
    const connected = Boolean(profileId) && profileId === status.profileId && status.signedIn && status.planUsageGranted;
    let note = connected ? "" : voice.state.chatNote;
    if (!connected && profileId && !connecting) {
      note = status.profileId === profileId && status.signedIn
        ? "ChatGPT plan usage is not available for this account. Connect again."
        : "The ChatGPT session is no longer valid. Sign in again.";
    }
    voice.setChat({
      connected,
      connecting: connected ? false : connecting,
      note,
    });
  } catch {
    if (generation !== connectGeneration) return;
    voice.setChat({ connected: false, connecting, note: voice.state.chatNote });
  }
  broadcast(SESSION_STATUS_CHANGED);
}

let connectGeneration = 0;

async function disconnectChat() {
  if (disconnecting) return;
  disconnecting = true;
  ++connectGeneration;
  broadcast(SESSION_STATUS_CHANGED);
  try {
    const client = createAssistantClient({ token: await helperToken() });
    const result = await client.disconnect();
    if (replyLock) stopSpeaking();
    await local.set({ [CHAT_PROFILE_KEY]: "" });
    voice.setChat({ note: result.message || "ChatGPT disconnected." });
  } catch (error) {
    voice.setChat({ connected: voice.state.chatConnected, note: error.message });
  } finally {
    disconnecting = false;
    broadcast(SESSION_STATUS_CHANGED);
  }
}

async function connectChat() {
  const generation = ++connectGeneration;
  voice.setChat({ connected: false, connecting: true, note: "A ChatGPT window was opened. Sign in with the account that should answer." });
  broadcast(SESSION_STATUS_CHANGED);
  let previous = "";
  try {
    previous = (await readChatStatus()).profileId || "";
    const response = await fetch("http://127.0.0.1:8765/api/auth/start", {
      method: "POST",
      headers: {
        "X-Ethos-Request": "1",
        Authorization: `Bearer ${await helperToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ intent: "register", fresh: true }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body?.error?.message || "ChatGPT sign-in could not start.");
  } catch (error) {
    if (generation !== connectGeneration) return;
    voice.setChat({ connected: false, connecting: false, note: friendlyError(error.message) });
    broadcast(SESSION_STATUS_CHANGED);
    return;
  }
  let planPrompted = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (generation !== connectGeneration) return;
    try {
      const status = await readChatStatus();
      const switched = status.profileId && status.profileId !== previous;
      if (switched && status.signedIn && !status.planUsageGranted && !planPrompted) {
        planPrompted = true;
        await fetch("http://127.0.0.1:8765/api/auth/start", {
          method: "POST",
          headers: {
            "X-Ethos-Request": "1",
            Authorization: `Bearer ${await helperToken()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ intent: "enable-plan" }),
        }).catch(() => {});
      }
      if (switched && status.signedIn && status.planUsageGranted) {
        await local.set({ [CHAT_PROFILE_KEY]: status.profileId });
        voice.setChat({ connected: true, connecting: false, note: "" });
        broadcast(SESSION_STATUS_CHANGED);
        return;
      }
    } catch { /* keep waiting for the sign-in window */ }
  }
  if (generation !== connectGeneration) return;
  voice.setChat({ connected: false, connecting: false, note: "ChatGPT sign-in was not finished. Connect again." });
  await refreshAccount();
}

function recentMessages() {
  return voice.snapshot().messages
    .filter((message) => message.content && (message.role === "user" || message.role === "assistant"))
    .filter((message) => message.role !== "assistant" || (!/\[[^\]\n]{2,80}\]/.test(message.content) && !isOperatorAside(message.content)))
    .slice(-8)
    .map((message) => ({ role: message.role, content: message.content }));
}

function stopPlayback() {
  try { capturePort?.postMessage({ type: "stop-playback" }); } catch { /* offscreen already closed */ }
  playbackWaiter?.resolve();
  playbackWaiter = null;
}

function beginSpeech(replyId) {
  if (!capturePort) throw new Error("The offscreen audio document is unavailable.");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Speech playback did not finish.")), 120000);
    playbackWaiter = {
      id: replyId,
      replyId,
      clips: [],
      played: 0,
      resolve: () => { clearTimeout(timer); resolve(); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    };
  });
}

function queueSpeechClip(speechId, wav, charStart, charLength, filler = false) {
  if (!playbackWaiter || playbackWaiter.id !== speechId) return;
  playbackWaiter.clips.push({ charStart, charLength, filler });
  postPlay(speechId, wav);
}

function postPlay(id, wav) {
  capturePort?.postMessage({
    type: "play",
    id,
    b64: encodePcm(wav),
    sinkId: voice.state.selectedOutputId || "",
    sinkLabel: voice.state.selectedOutputName || "",
    monitorId: voice.state.monitorOutputId || "",
    monitorLabel: voice.state.monitorOutputName || "",
  });
}

let testingSpeaker = false;

async function testSpeaker() {
  if (testingSpeaker || replyLock || !capturePort) return;
  testingSpeaker = true;
  try {
    const client = createAssistantClient({ token: await helperToken() });
    const { ethosSpeechVoice, ethosSpeechSpeed } = await local.get(["ethosSpeechVoice", "ethosSpeechSpeed"]);
    const wav = await client.synthesize("This is a voice test. If the call can hear this, the speaker is set up.", ethosSpeechVoice, ethosSpeechSpeed);
    if (replyLock) return;
    const id = `test-${crypto.randomUUID()}`;
    postPlay(id, wav);
    capturePort?.postMessage({ type: "play-end", id });
  } catch (error) {
    voice.state.lastError = friendlyError(error?.message || "The voice test could not play.");
    broadcast(SESSION_ERROR);
  } finally {
    testingSpeaker = false;
  }
}

async function refineTurn(fallback) {
  const startedAt = voice.state.startedAt;
  suppressAudio = true;
  voice.beginTranscript();
  broadcast(SESSION_STATUS_CHANGED);
  const speechId = crypto.randomUUID();
  let spokenDone = null;
  try {
    spokenDone = beginSpeech(speechId);
  } catch { /* the answer can still be shown if speech cannot start */ }
  let text = fallback;
  let heardError = "";
  try {
    const wav = takeUtteranceWav();
    if (wav) {
      const heard = await createAssistantClient({ token: await helperToken() }).transcribe(wav);
      if (!panelOwned || voice.state.startedAt !== startedAt) return;
      if (heard) {
        text = heard;
        voice.replaceLatestUser(heard);
        broadcast(SESSION_STATUS_CHANGED);
        persist();
      }
    }
  } catch (error) {
    heardError = error?.message || "";
    text = fallback;
  }
  if (!panelOwned || voice.state.startedAt !== startedAt) return;
  if (userStop || !text || text === LOCAL_PLACEHOLDER) {
    stopPlayback();
    if (!userStop) {
      if (fallback === LOCAL_PLACEHOLDER) {
        voice.dropPlaceholderQuestion();
        voice.noteListenMiss(heardError);
      }
      suppressAudio = false;
      broadcast(SESSION_STATUS_CHANGED);
      persist();
    }
    return;
  }
  answerTurn(text, speechId, spokenDone);
}

async function answerTurn(text, speechId, spokenDone) {
  if (replyLock) return;
  replyLock = true;
  suppressAudio = true;
  const replyId = voice.startReply();
  broadcast(SESSION_STATUS_CHANGED);
  const abort = new AbortController();
  replyAbort = abort;
  try {
    const token = await helperToken();
    const client = createAssistantClient({ token });
    let status;
    try {
      status = await client.status();
    } catch (error) {
      if (/unauthorized|pair/i.test(error.message)) {
        const fresh = await helperToken(true);
        status = await createAssistantClient({ token: fresh }).status();
      } else {
        throw error;
      }
    }
    const saved = await local.get([CHAT_PROFILE_KEY, RESUME_KEY, CONTEXT_KEY, JOB_DESCRIPTION_KEY, PROMPT_KEY, "ethosSpeechVoice", "ethosSpeechSpeed"]);
    const customPrompt = String(saved[PROMPT_KEY] || "").trim();
    const ownAccount = saved[CHAT_PROFILE_KEY] && saved[CHAT_PROFILE_KEY] === status.profileId && status.signedIn && status.planUsageGranted;
    if (!ownAccount) {
      voice.setChat({ connected: false, connecting: false, note: "The ChatGPT session is no longer valid. Sign in again." });
      throw new Error("Connect your ChatGPT account in the sidebar. Answers use that account.");
    }
    const active = createAssistantClient({ token: await helperToken() });
    let activeSpeechId = speechId;
    let activeSpeechDone = spokenDone;
    if (!activeSpeechDone) {
      activeSpeechId = replyId;
      activeSpeechDone = beginSpeech(replyId);
    } else if (playbackWaiter?.id === activeSpeechId) {
      playbackWaiter.replyId = replyId;
    }
    let queued = "";
    let clips = 0;
    let speakChain = Promise.resolve();
    // The built-in interview rules (scripted replies, retries, answer filters) only apply to the built-in prompt.
    const scripted = customPrompt ? "" : presenceReply(text);
    const attempts = customPrompt ? 1 : 2;
    const screened = (visible, attempt) => !customPrompt && (isOperatorAside(visible) || (attempt === 0 && isHypotheticalAnswer(visible)));
    const queueText = (visible, flush) => {
      if (!visible) return;
      if (!visible.startsWith(queued)) {
        if (queued) return;
        queued = "";
      }
      let step = nextSpokenChunk(queued.length, visible, flush);
      while (step.chunk) {
        const chunk = step.chunk.slice(0, 2000);
        const charStart = queued.length;
        const charLength = step.read - queued.length;
        queued = visible.slice(0, step.read);
        clips += 1;
        speakChain = speakChain.then(async () => {
          if (abort.signal.aborted) return;
          const wav = await active.synthesize(chunk, saved.ethosSpeechVoice, saved.ethosSpeechSpeed);
          if (abort.signal.aborted) return;
          queueSpeechClip(activeSpeechId, wav, charStart, charLength);
        });
        step = nextSpokenChunk(queued.length, visible, flush);
      }
    };
    const baseInstructions = buildVoiceInstructions({
      prompt: customPrompt,
      defaultPrompt: customPrompt ? "" : await loadDefaultPrompt(),
      resume: saved[RESUME_KEY],
      context: saved[CONTEXT_KEY],
      jobDescription: saved[JOB_DESCRIPTION_KEY],
    });
    const repair = "\n\nThe previous draft cannot be spoken. Use the past tense. Name my current company or my most recent company and its product in the first sentence. Do not say I'd or I would. Start with one word at most.";
    let answer = scripted;
    if (!answer) {
      for (let attempt = 0; attempt < attempts && !answer; attempt += 1) {
        const attemptAbort = new AbortController();
        const stopAttempt = () => attemptAbort.abort();
        abort.signal.addEventListener("abort", stopAttempt);
        let blocked = false;
        let released = false;
        try {
          answer = await active.streamAnswer({
            messages: recentMessages().filter((message) => message.content.trim()),
            instructions: baseInstructions + (attempt ? repair : ""),
            signal: attemptAbort.signal,
            onDelta: (content) => {
              const visible = shapeSpokenAnswer(content);
              voice.appendReply(replyId, visible);
              broadcast(SESSION_STATUS_CHANGED);
              if (abort.signal.aborted || blocked || !visible) return;
              if (!released) {
                if (!readyToSpeak(visible)) return;
                if (screened(visible, attempt)) {
                  blocked = true;
                  attemptAbort.abort();
                  return;
                }
                released = true;
              }
              queueText(visible, false);
            },
          });
          answer = shapeSpokenAnswer(answer);
          if (!answer || screened(answer, attempt)) {
            blocked = true;
            answer = "";
          }
        } catch (error) {
          if (abort.signal.aborted) throw error;
          if (!blocked) throw error;
          answer = "";
        } finally {
          abort.signal.removeEventListener("abort", stopAttempt);
        }
        if (!answer) {
          queued = "";
          voice.appendReply(replyId, "");
        }
      }
    }
    if (abort.signal.aborted) return;
    const body = shapeSpokenAnswer(answer);
    voice.appendReply(replyId, body);
    voice.finishReply(replyId);
    if (!body) throw new Error("ChatGPT returned an empty answer.");
    queueText(body, true);
    await speakChain;
    if (abort.signal.aborted) return;
    if (!clips) throw new Error("ChatGPT returned an empty answer.");
    capturePort?.postMessage({ type: "play-end", id: activeSpeechId });
    broadcast(SESSION_STATUS_CHANGED);
    persist();
    await activeSpeechDone;
    if (abort.signal.aborted) return;
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (abort.signal.aborted) return;
    voice.finishSpeaking(replyId);
    broadcast(SESSION_STATUS_CHANGED);
    persist();
  } catch (error) {
    stopPlayback();
    if (abort.signal.aborted) {
      voice.finishSpeaking(replyId);
    } else {
      voice.replyFailed(error.message);
      if (chatNeedsConnect(error.message)) {
        voice.setChat({ connected: false, connecting: false, note: friendlyError(error.message) });
      }
    }
    broadcast(SESSION_ERROR);
    persist();
  } finally {
    if (replyAbort === abort) replyAbort = null;
    suppressAudio = false;
    replyLock = false;
    if (panelOwned && !abort.signal.aborted && callerSaidGoodbye(text)) {
      stopPanelSession("The caller said goodbye.");
    }
  }
}

function stopSpeaking() {
  replyAbort?.abort();
  stopPlayback();
  voice.finishSpeaking();
  suppressAudio = false;
  replyLock = false;
  broadcast(SESSION_STATUS_CHANGED);
  persist();
}

async function notifyCallFinished() {
  try {
    const response = await fetch("/api/notifications/call-finished", {
      method: "POST", headers: helperHeaders(await helperToken()), keepalive: true,
    });
    if (!response.ok) throw new Error("Telegram delivery failed.");
  } catch {
    voice.state.lastError = "Call finished. Telegram notification could not be confirmed.";
    broadcast(SESSION_ERROR);
  }
}

function stopPanelSession(endNotice = "", manualFinish = false) {
  const notify = panelOwned && Boolean(voice.state.startedAt) && (endNotice || manualFinish);
  userStop = true;
  localListen = false;
  localHeard = false;
  localBusy = false;
  clearLocalSilence();
  clearQuestionTimer();
  pendingQuestion = "";
  clearUtterance();
  clearTimeout(finalizingTimer);
  stopSpeaking();
  panelOwned = false;
  forwarder?.stop();
  forwarder = null;
  try { capturePort?.postMessage({ type: "stop" }); } catch { /* offscreen already closed */ }
  voice.stop(endNotice);
  if (notify) void notifyCallFinished();
  broadcast(SESSION_STATUS_CHANGED);
  persist();
  userStop = false;
}

function handlePanelMessage(message) {
  if (!message || typeof message.type !== "string") return;
  if (message.type === UI_GET_STATE) {
    restored.then(() => broadcast(SESSION_SNAPSHOT));
    return;
  }
  if (message.type === UI_SELECT_OUTPUT) {
    voice.selectOutput(message.deviceId, message.deviceName, message.manual !== false);
    persist();
    broadcast(SESSION_STATUS_CHANGED);
    return;
  }
  if (message.type === UI_SELECT_MONITOR) {
    voice.selectMonitor(message.deviceId, message.deviceName, message.manual !== false);
    persist();
    broadcast(SESSION_STATUS_CHANGED);
    return;
  }
  if (message.type === UI_TEST_SPEAKER) {
    testSpeaker();
    return;
  }
  if (message.type === UI_SELECT_DEVICE) {
    if (voice.selectDevice(message.deviceId, message.deviceName, message.manual)) {
      persist();
      broadcast(SESSION_STATUS_CHANGED);
    }
    return;
  }
  if (message.type === UI_START_SESSION) {
    startPanelSession(message.deviceId, message.deviceName);
    return;
  }
  if (message.type === UI_STOP_SESSION) {
    stopPanelSession("", true);
    return;
  }
  if (message.type === UI_STOP_SPEAKING) {
    stopSpeaking();
    return;
  }
  if (message.type === UI_CLEAR_CONVERSATION) {
    voice.clearConversation();
    persist();
    broadcast(SESSION_STATUS_CHANGED);
    return;
  }
  if (message.type === UI_CONNECT_CHATGPT) {
    connectChat();
    return;
  }
  if (message.type === UI_DISCONNECT_CHATGPT) {
    disconnectChat();
    return;
  }
  if (message.type === UI_DEVICE_LOST) {
    stopPanelSession();
    voice.fail("The selected audio device was disconnected. Choose another microphone.");
    broadcast(CAPTURE_ERROR);
    persist();
  }
}

function acceptCapture(message) {
  if (!panelOwned || userStop) return;
  if (voice.state.sessionStatus !== "connecting" && voice.state.sessionStatus !== "reconnecting") {
    try { capturePort?.postMessage({ type: "stop" }); } catch { /* already closed */ }
    return;
  }
  const result = voice.confirmCapture(message.deviceId, message.label);
  if (!result.ok) {
    forwarder?.stop();
    forwarder = null;
    try { capturePort?.postMessage({ type: "stop" }); } catch { /* already closed */ }
    broadcast(CAPTURE_ERROR);
    persist();
    return;
  }
  recoverAttempts = 0;
  broadcast(SESSION_STATUS_CHANGED);
  persist();
}

onConnect((port) => {
  if (port.name === "voice-panel") {
    panelPorts.add(port);
    port.onMessage.addListener(handlePanelMessage);
    port.onDisconnect.addListener(() => {
      panelPorts.delete(port);
    });
    const sendSnapshot = () => {
      try { port.postMessage({ type: SESSION_SNAPSHOT, state: voice.snapshot() }); } catch { /* panel closed */ }
    };
    // Send the saved devices first so the panel never auto-picks over them, then the account status.
    restored.then(sendSnapshot).then(() => refreshAccount().catch(() => {})).then(sendSnapshot);
    return;
  }
  if (port.name !== "speech-capture") return;
  capturePort = port;
  port.onMessage.addListener((message) => {
    if (message?.type === "pcm") {
      forwarder?.noteCapture(message);
      if (!suppressAudio) {
        forwarder?.pushEncoded(message.b64, message.byteLength);
        rememberUtterance(message.b64, message.byteLength, message.level);
      }
      if (localListen) noteLocalLevel(Number(message.level) || 0);
      if (panelOwned && Number.isFinite(Number(message.level))) {
        voice.noteLevel(message.level);
        for (const panel of panelPorts) {
          try { panel.postMessage({ type: AUDIO_LEVEL, level: voice.state.level }); } catch { /* panel closed */ }
        }
      }
      return;
    }
    if (message?.type === "playback-chunk" && playbackWaiter?.id === message.id) {
      const clip = playbackWaiter.clips[playbackWaiter.played];
      playbackWaiter.played += 1;
      if (clip?.filler) return;
      if (clip && playbackWaiter.replyId) voice.noteSpeechChunk(playbackWaiter.replyId, clip.charStart, clip.charLength, message.duration);
      else if (playbackWaiter.replyId) voice.noteSpeechClock(playbackWaiter.replyId, message.duration);
      broadcast(SESSION_STATUS_CHANGED);
      return;
    }
    if (message?.type === "playback-started" && playbackWaiter?.id === message.id) {
      voice.noteSpeechClock(playbackWaiter.replyId, message.duration);
      broadcast(SESSION_STATUS_CHANGED);
      return;
    }
    if (message?.type === "playback-ended" && playbackWaiter?.id === message.id) {
      playbackWaiter.resolve();
      playbackWaiter = null;
      return;
    }
    if (message?.type === "playback-error" && playbackWaiter?.id === message.id) {
      playbackWaiter.reject(new Error(message.message || "Speech playback failed."));
      playbackWaiter = null;
      return;
    }
    if (message?.type === "playback-error" && String(message.id || "").startsWith("test-")) {
      voice.state.lastError = friendlyError(message.message || "The voice test could not play.");
      broadcast(SESSION_ERROR);
      return;
    }
    if (message?.type === "started") {
      acceptCapture(message);
      return;
    }
    if (message?.type === "speech") {
      handleHostMessage(message.message);
      return;
    }
    if (message?.type === "track-ended") {
      forwarder?.stop();
      forwarder = null;
      if (panelOwned && !userStop) {
        voice.fail("The selected audio device was disconnected.");
        broadcast(CAPTURE_ERROR);
        persist();
      }
      return;
    }
  });
  port.onDisconnect.addListener(() => {
    if (capturePort === port) capturePort = null;
  });
});
