import test from "node:test";
import assert from "node:assert/strict";
import { callerAudio } from "../app/modules/caller-audio.js";
import { resolveListenSource } from "../app/modules/voice-session.js";

test("a saved screen-sharing choice opens Windows playback capture on the next start", () => {
  const devices = [callerAudio, { deviceId: "mic", label: "Microphone" }];
  const previous = { selectedDeviceId: "frogvoice:shared-audio", selectedDeviceName: "Choose a tab or screen…", inputManual: true };
  assert.equal(resolveListenSource(devices, previous), callerAudio);
  assert.equal(resolveListenSource(devices, {}), callerAudio);
});
