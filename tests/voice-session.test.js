import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseCableSpeaker,
  callerSaidGoodbye,
  canListenWithoutHost,
  chooseListenDevice,
  chooseSpeaker,
  matchListedDevice,
  resolvePlaybackSink,
  resolveListenSource,
  playbackDefaults,
  createVoiceSession,
  chatNeedsConnect,
  friendlyError,
} from "../app/modules/voice-session.js";
import { callerAudio } from "../app/modules/caller-audio.js";

test("an explicit call ending waits for acknowledgment and keeps the transcript", () => {
  for (const line of ["Thanks for your time. Goodbye!", "That concludes our interview.", "Bye bye."]) {
    assert.equal(callerSaidGoodbye(line), true);
  }
  for (const line of ["Should we wrap up?", "How would you say goodbye?", "Thanks.", ""]) {
    assert.equal(callerSaidGoodbye(line), false);
  }
  const voice = createVoiceSession();
  voice.replaceOpenQuestion("Goodbye.");
  voice.stop("The caller said goodbye.");
  assert.equal(voice.snapshot().sessionStatus, "ended");
  assert.equal(voice.snapshot().isCapturing, false);
  assert.equal(voice.snapshot().messages.length, 1);
  voice.stop();
  assert.equal(voice.snapshot().endNotice, "");
  assert.equal(voice.snapshot().sessionStatus, "idle");
});

test("legacy cable input migrates to caller audio and an explicit cable preference survives restart", () => {
  const cable = { deviceId: "vb", label: "CABLE Output" };
  const listed = [callerAudio, cable];
  const voice = createVoiceSession();
  voice.restore({ selectedDeviceId: "vb", selectedDeviceName: cable.label });
  assert.equal(resolveListenSource(listed, voice.snapshot()), callerAudio);
  assert.equal(resolveListenSource([cable], voice.snapshot()), cable);
  voice.selectDevice(cable.deviceId, cable.label, true);
  const reopened = createVoiceSession();
  reopened.restore(voice.snapshot());
  assert.equal(resolveListenSource(listed, reopened.snapshot()), cable);
});

test("dual playback defaults upgrade existing installs and preserve later manual choices", () => {
  const speaker = { deviceId: "sp", label: "Speakers" };
  const headphones = { deviceId: "hp", label: "USB Headset" };
  const cable = { deviceId: "vb", label: "CABLE Input" };
  const outputs = [speaker, headphones, cable];
  const voice = createVoiceSession();
  for (const saved of [{}, { selectedOutputId: "hp", monitorOutputId: null }]) {
    voice.restore(saved);
    assert.deepEqual(playbackDefaults(outputs, voice.snapshot()), { speaker: cable, monitor: headphones });
  }
  voice.selectMonitor(null, null);
  voice.selectOutput("sp", "Speakers");
  const reopened = createVoiceSession();
  reopened.restore(voice.snapshot());
  assert.deepEqual(playbackDefaults(outputs, reopened.snapshot()), { speaker, monitor: null });
  assert.deepEqual(playbackDefaults([headphones], {}), { speaker: headphones, monitor: null });
});

test("a final can start an answer without counting the request twice", () => {
  const session = createVoiceSession();
  session.markConnecting();
  session.selectDevice("cable", "CABLE Output");
  session.state.selectedDeviceId = "cable";
  assert.equal(session.confirmCapture("cable", "CABLE Output").ok, true);
  session.noteHypothesis("how do I");
  session.noteHypothesis("how do I troubleshoot a database connection timeout");
  assert.equal(session.snapshot().messages.length, 0);
  const decision = session.noteRecognized({
    type: "recognized",
    text: "how do I troubleshoot a database connection timeout",
    resultId: 4,
    endpointLatencyMs: 300,
  });
  const again = session.noteRecognized({
    type: "recognized",
    text: "how do I troubleshoot a database connection timeout",
    resultId: 4,
    endpointLatencyMs: 300,
  });
  const view = session.snapshot();
  assert.equal(decision.kind, "turn");
  assert.equal(again.kind, "duplicate");
  assert.equal(view.messages.length, 1);
  assert.equal(view.messages[0].role, "user");
  assert.equal(view.aiRequests, 0);
  session.holdInput();
  session.beginTranscript();
  assert.equal(session.snapshot().sessionStatus, "finalizing");
  assert.equal(session.replaceLatestUser("Tell me about a time you had to meet a tight deadline. What was your approach?"), true);
  assert.match(session.snapshot().messages[0].content, /What was your approach/);
  assert.equal(session.noteRecognized({ type: "recognized", text: "how are you doing", resultId: 9 }).kind, "suppressed");
  const replyId = session.startReply();
  session.noteSpeechChunk(replyId, 4, 11, 1.2);
  const highlighted = session.snapshot().messages.at(-1);
  assert.equal(highlighted.speechCursor, 4);
  assert.equal(highlighted.speechChunkChars, 11);
  session.appendReply(replyId, "Doing well.");
  assert.equal(session.finishReply(replyId), "Doing well.");
  session.startSpeaking(replyId);
  session.finishSpeaking(replyId);
  const spoken = session.snapshot();
  assert.equal(spoken.aiRequests, 1);
  assert.equal(spoken.messages.at(-1).role, "assistant");
  assert.equal(spoken.sessionStatus, "listening");
  assert.equal(spoken.suppressInput, false);
});

test("several sentences stay one question until the speaker pauses", () => {
  const session = createVoiceSession();
  session.markConnecting();
  session.selectDevice("cable", "CABLE Output");
  session.state.selectedDeviceId = "cable";
  session.confirmCapture("cable", "CABLE Output");
  session.noteRecognized({ type: "recognized", text: "Tell me about a time you had to meet a tight deadline.", resultId: 1 });
  session.noteRecognized({ type: "recognized", text: "What was your approach?", resultId: 2 });
  assert.equal(session.replaceOpenQuestion("Tell me about a time you had to meet a tight deadline. What was your approach?"), true);
  const view = session.snapshot();
  assert.equal(view.messages.length, 1);
  assert.equal(view.messages[0].content, "Tell me about a time you had to meet a tight deadline. What was your approach?");
  assert.equal(view.sessionStatus, "listening");
  assert.equal(view.suppressInput, false);
});

test("a different opened device is rejected", () => {
  const session = createVoiceSession();
  session.selectDevice("cable", "CABLE Output");
  session.markConnecting();
  const result = session.confirmCapture("default-mic", "Microphone");
  assert.equal(result.ok, false);
  assert.equal(session.snapshot().isCapturing, false);
  assert.match(session.snapshot().lastError, /could not be opened/);
});

test("a finished session drops the chat under the start button", () => {
  const session = createVoiceSession();
  session.restore({
    selectedDeviceId: "cable",
    messages: [
      { id: "u1", role: "user", content: "hello", timestamp: 1 },
      { id: "a1", role: "assistant", content: "Hello.", timestamp: 2 },
    ],
  });
  assert.equal(session.snapshot().messages.length, 0);
  assert.equal(session.snapshot().selectedDeviceId, "cable");
  session.restore({
    messages: [
      { id: "u1", role: "user", content: "hello", timestamp: 1 },
      { id: "a1", role: "assistant", content: "Hello.", timestamp: 2 },
    ],
  }, { interrupted: true });
  assert.deepEqual(session.snapshot().messages.map((item) => item.content), ["hello", "Hello."]);
  session.stop();
  assert.equal(session.snapshot().messages.length, 0);
  assert.equal(session.snapshot().sessionStatus, "idle");
});

test("speech plays through headphones and stays out of the capture cable", () => {
  const speaker = chooseSpeaker([
    { deviceId: "cable-in", kind: "audiooutput", label: "CABLE In 16 Ch (2- VB-Audio Virtual Cable)" },
    { deviceId: "cable-speakers", kind: "audiooutput", label: "Speakers (2- VB-Audio Virtual Cable)" },
    { deviceId: "phones", kind: "audiooutput", label: "Headphones (2- High Definition Audio Device)" },
    { deviceId: "cable-out", kind: "audioinput", label: "CABLE Output (2- VB-Audio Virtual Cable)" },
  ]);
  assert.equal(speaker.deviceId, "phones");
  assert.equal(chooseSpeaker([{ deviceId: "blank", kind: "audiooutput", label: "" }]), null);
  assert.equal(chooseCableSpeaker([
    { deviceId: "cable-in", kind: "audiooutput", label: "CABLE In 16 Ch (2- VB-Audio Virtual Cable)" },
    { deviceId: "cable-speakers", kind: "audiooutput", label: "Speakers (2- VB-Audio Virtual Cable)" },
  ]).deviceId, "cable-speakers");
  assert.equal(chooseListenDevice([
    { deviceId: "mic", kind: "audioinput", label: "Microphone" },
    { deviceId: "cable-out", kind: "audioinput", label: "CABLE Output (2- VB-Audio Virtual Cable)" },
  ]).deviceId, "cable-out");
  const outputs = [
    { deviceId: "cable-in", kind: "audiooutput", label: "CABLE In 16 Ch (2- VB-Audio Virtual Cable)" },
    { deviceId: "cable-speakers", kind: "audiooutput", label: "Speakers (2- VB-Audio Virtual Cable)" },
    { deviceId: "phones", kind: "audiooutput", label: "Headphones (2- High Definition Audio Device)" },
  ];
  assert.equal(resolvePlaybackSink(outputs, "cable-speakers", "").deviceId, "cable-speakers");
  assert.equal(resolvePlaybackSink(outputs, "", "").deviceId, "cable-speakers");
});

test("the main CABLE Input is chosen over the 16 channel point", () => {
  const outputs = [
    { deviceId: "headset", kind: "audiooutput", label: "Headphones (DGM20 USB Microphone)" },
    { deviceId: "cable-16", kind: "audiooutput", label: "CABLE In 16ch (VB-Audio Virtual Cable)" },
    { deviceId: "cable-in", kind: "audiooutput", label: "CABLE Input (VB-Audio Virtual Cable)" },
  ];
  assert.equal(chooseCableSpeaker(outputs).deviceId, "cable-in");
  assert.equal(resolvePlaybackSink(outputs, "", "").deviceId, "cable-in");
  assert.equal(chooseCableSpeaker(outputs.slice(0, 2)).deviceId, "cable-16");
});

test("speaker choices survive a restart", () => {
  const session = createVoiceSession();
  session.restore({
    selectedDeviceId: "cable-out",
    selectedOutputId: "cable-in",
    selectedOutputName: "CABLE Input (VB-Audio Virtual Cable)",
    monitorOutputId: "headset",
    monitorOutputName: "Headphones (DGM20 USB Microphone)",
  });
  const view = session.snapshot();
  assert.equal(view.selectedOutputId, "cable-in");
  assert.equal(view.monitorOutputId, "headset");
  session.selectMonitor(null, null);
  assert.equal(session.snapshot().monitorOutputId, null);
});

test("errors stay short and free of stack traces", () => {
  const text = friendlyError("Error: boom at background.js:40\n    at start");
  assert.equal(text, "Listening could not start.");
  assert.doesNotMatch(text, /background\.js/);
  assert.match(friendlyError("The selected audio device was disconnected. Choose another microphone."), /selected audio device/);
  assert.equal(chatNeedsConnect("The ChatGPT session is no longer valid. Sign in again."), true);
  assert.equal(chatNeedsConnect("Connect your ChatGPT account in the sidebar. Answers use that account."), true);
  assert.equal(chatNeedsConnect("Speech playback did not finish."), false);
});

test("a missing Windows recognizer still keeps the selected device", () => {
  assert.equal(canListenWithoutHost("No en-US Windows speech recognizer is installed."), true);
  assert.equal(canListenWithoutHost("The Windows speech host could not start."), true);
  assert.equal(canListenWithoutHost("The Windows speech host disconnected."), true);
  assert.equal(canListenWithoutHost("Microphone permission was denied."), false);
  const inputs = [
    { deviceId: "new-id", kind: "audioinput", label: "CABLE Output (VB-Audio Virtual Cable)" },
    { deviceId: "mic", kind: "audioinput", label: "Microphone Array" },
  ];
  assert.equal(matchListedDevice(inputs, "old-id", "CABLE Output (VB-Audio Virtual Cable)").deviceId, "new-id");
  assert.equal(matchListedDevice(inputs, "mic", "Microphone Array").deviceId, "mic");
  const session = createVoiceSession();
  session.selectDevice("mic", "CABLE Output");
  session.markConnecting();
  session.useLocalTranscription();
  const opened = session.confirmCapture("mic", "CABLE Output");
  assert.equal(opened.ok, true);
  assert.equal(session.state.hostFallback, true);
  assert.equal(session.state.hostConnected, false);
  assert.equal(session.state.sessionStatus, "listening");
  session.replaceOpenQuestion("…");
  session.dropPlaceholderQuestion();
  assert.equal(session.state.messages.length, 0);
  session.noteListenMiss("whisper model missing");
  assert.equal(session.state.sessionStatus, "listening");
  assert.match(session.state.lastError, /Built-in transcription/);
});
