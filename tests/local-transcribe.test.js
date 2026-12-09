import assert from "node:assert/strict";
import test from "node:test";
import { boostQuietPcm, parseWhisperTranscript } from "../helper/lib/local-transcribe.js";

test("whisper output keeps the spoken line and drops the log", () => {
  const text = parseWhisperTranscript(`[00:00:00.000 --> 00:00:04.000] Tell me about a time you had to meet a tight deadline. What was your approach?
whisper_init_from_file_with_params_no_state: loading model
`);
  assert.equal(text, "Tell me about a time you had to meet a tight deadline. What was your approach?");
});

test("quiet speech is raised before it is transcribed", () => {
  const wav = Buffer.alloc(44 + 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + 4, 4);
  wav.write("WAVE", 8);
  wav.write("fmt ", 12);
  wav.writeUInt32LE(16, 16);
  wav.write("data", 36);
  wav.writeUInt32LE(4, 40);
  wav.writeInt16LE(1000, 44);
  wav.writeInt16LE(-1000, 46);
  const boosted = boostQuietPcm(wav);
  assert.equal(boosted.readInt16LE(44), 6000);
  assert.equal(boosted.readInt16LE(46), -6000);
});
