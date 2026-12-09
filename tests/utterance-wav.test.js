import assert from "node:assert/strict";
import test from "node:test";
import { wavFromFrames, wavFromPcm } from "../app/modules/utterance-wav.js";

function frame(level, samples = 1600) {
  return { pcm: new Uint8Array(samples * 2), level };
}

test("a spoken stretch becomes a 16 kHz wav and silence does not", () => {
  const frames = [frame(0), frame(0.2), frame(0.4), frame(0.3), frame(0)];
  const wav = wavFromFrames(frames, { preRoll: 1, postRoll: 1 });
  assert.equal(wav.length, 44 + 5 * 1600 * 2);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), "RIFF");
  assert.equal(new DataView(wav.buffer).getUint32(24, true), 16000);
  assert.equal(wavFromFrames([frame(0), frame(0.01)]), null);
  const direct = wavFromPcm(new Uint8Array(3200));
  assert.equal(direct.length, 44 + 3200);
});
