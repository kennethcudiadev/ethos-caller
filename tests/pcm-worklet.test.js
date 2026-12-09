import assert from "node:assert/strict";
import test from "node:test";

class Port {
  constructor() {
    this.packets = [];
    this.onmessage = null;
  }

  postMessage(message) {
    if (message?.type === "pcm") this.packets.push(new Int16Array(message.pcm.slice(0)));
  }
}

globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = new Port();
  }
};
let Downsampler;
globalThis.registerProcessor = (_name, ctor) => { Downsampler = ctor; };
globalThis.sampleRate = 48000;
await import("../app/scripts/pcm-worklet.js");

function tone(rate, frequency, seconds) {
  const length = Math.floor(rate * seconds);
  const samples = [];
  for (let index = 0; index < length; index += 128) {
    const frames = Math.min(128, length - index);
    const block = new Float32Array(frames);
    for (let frame = 0; frame < frames; frame += 1) {
      const time = index + frame;
      block[frame] = Math.sin((2 * Math.PI * frequency * time) / rate);
    }
    samples.push(block);
  }
  return samples;
}

function rms(blocks) {
  let sum = 0;
  let count = 0;
  for (const block of blocks) {
    for (let index = 160; index < block.length; index += 1) {
      const sample = block[index] / 32768;
      sum += sample * sample;
      count += 1;
    }
  }
  return count ? Math.sqrt(sum / count) : 0;
}

function run(rate, frequency) {
  globalThis.sampleRate = rate;
  const processor = new Downsampler();
  for (const block of tone(rate, frequency, 0.5)) processor.process([[block]]);
  return rms(processor.port.packets);
}

test("a speech tone passes and a tone above 8 kHz is rejected", () => {
  const speech = run(48000, 1000);
  const alias = run(48000, 12000);
  assert.ok(speech > 0.5, `speech tone rms ${speech}`);
  assert.ok(alias < speech * 0.08, `aliased tone rms ${alias} against speech ${speech}`);
});

test("16 kHz audio is copied without dropping the tone", () => {
  const speech = run(16000, 1000);
  assert.ok(speech > 0.6, `passthrough rms ${speech}`);
});
