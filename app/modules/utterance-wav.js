const SAMPLE_RATE = 16000;

function concat(parts) {
  const length = parts.reduce((sum, part) => sum + part.length, 0);
  const pcm = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    pcm.set(part, offset);
    offset += part.length;
  }
  return pcm;
}

export function wavFromPcm(pcm, sampleRate = SAMPLE_RATE) {
  const bytes = pcm instanceof Uint8Array ? pcm : new Uint8Array(pcm);
  const wav = new Uint8Array(44 + bytes.length);
  const view = new DataView(wav.buffer);
  const write = (offset, text) => {
    for (let index = 0; index < text.length; index += 1) wav[offset + index] = text.charCodeAt(index);
  };
  write(0, "RIFF");
  view.setUint32(4, 36 + bytes.length, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, bytes.length, true);
  wav.set(bytes, 44);
  return wav;
}

export function wavFromFrames(frames, options = {}) {
  const threshold = Number.isFinite(options.threshold) ? options.threshold : 0.02;
  const preRoll = options.preRoll ?? 6;
  const postRoll = options.postRoll ?? 6;
  const list = Array.isArray(frames) ? frames.filter((frame) => frame?.pcm?.length) : [];
  const firstSpeech = list.findIndex((frame) => frame.level >= threshold);
  if (firstSpeech < 0) return null;
  let lastSpeech = firstSpeech;
  for (let index = list.length - 1; index >= firstSpeech; index -= 1) {
    if (list[index].level >= threshold) {
      lastSpeech = index;
      break;
    }
  }
  const start = Math.max(0, firstSpeech - preRoll);
  const end = Math.min(list.length - 1, lastSpeech + postRoll);
  const pcm = concat(list.slice(start, end + 1).map((frame) => frame.pcm));
  if (pcm.length < SAMPLE_RATE * 2 * 0.4) return null;
  return wavFromPcm(pcm);
}
