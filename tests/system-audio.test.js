import assert from "node:assert/strict";
import test from "node:test";
import { callerAudio } from "../app/modules/caller-audio.js";

test("default Listen opens native audio, assembles PCM packets and cancels capture on Stop", async (t) => {
  const bucket = { getItem: () => JSON.stringify({ ethosHelperToken: "test-token" }) };
  // The desktop page loads the capture module and the background in the same window.
  for (const [name, value] of Object.entries({
    localStorage: bucket, sessionStorage: bucket, window: { addEventListener() {} },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  let signal;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "/api/audio/system");
    assert.equal(options.headers.Authorization, "Bearer test-token");
    signal = options.signal;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(13));
        controller.enqueue(new Uint8Array(3187));
        signal.addEventListener("abort", () => controller.close(), { once: true });
      },
    }));
  });
  const { onConnect } = await import("../app/bus.js");
  let capture;
  const received = Promise.withResolvers();
  onConnect(port => {
    capture = port;
    port.onMessage.addListener(message => {
      if (message.type === "started") assert.equal(message.deviceId, callerAudio.deviceId);
      if (message.type === "pcm") received.resolve(message);
      if (message.type === "speech") received.reject(new Error(message.message.message));
    });
  });
  await import("../app/scripts/offscreen.js");
  capture.postMessage({ type: "start", deviceId: callerAudio.deviceId });
  const packet = await received.promise;
  assert.equal(packet.byteLength, 3200);
  assert.equal(packet.inputFrames, 1600);
  capture.postMessage({ type: "stop" });
  assert.equal(signal.aborted, true);
});
