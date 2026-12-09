export function parseWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) {
    throw new Error("wav_too_short");
  }
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("wav_header_invalid");
  }
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  let dataBytes = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > buffer.length) break;
    if (id === "fmt " && size >= 16) {
      channels = buffer.readUInt16LE(start + 2);
      sampleRate = buffer.readUInt32LE(start + 4);
      bits = buffer.readUInt16LE(start + 14);
    } else if (id === "data") {
      dataBytes = size;
      break;
    }
    offset = start + size + (size % 2);
  }
  if (!sampleRate || !channels || !bits || !dataBytes) throw new Error("wav_missing_audio");
  const durationMs = Math.round((dataBytes / (sampleRate * channels * (bits / 8))) * 1000);
  return { sampleRate, channels, bits, dataBytes, durationMs };
}

export function speechRateFromSpeed(speed) {
  const numeric = Number(speed);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(-10, Math.min(10, Math.round((numeric - 1) * 10)));
}
