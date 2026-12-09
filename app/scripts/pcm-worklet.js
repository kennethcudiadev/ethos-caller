function lowpassKernel(inputRate) {
  const cutoff = Math.min(7000, inputRate * 0.45) / inputRate;
  const taps = 63;
  const mid = (taps - 1) / 2;
  const kernel = new Float32Array(taps);
  let sum = 0;
  for (let index = 0; index < taps; index += 1) {
    const offset = index - mid;
    const sinc = offset === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * offset) / (Math.PI * offset);
    const window = 0.54 - 0.46 * Math.cos((2 * Math.PI * index) / (taps - 1));
    kernel[index] = sinc * window;
    sum += kernel[index];
  }
  for (let index = 0; index < taps; index += 1) kernel[index] /= sum;
  return kernel;
}

class PcmDownsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.passthrough = this.step < 1.01;
    this.kernel = this.passthrough ? null : lowpassKernel(sampleRate);
    this.delay = new Float32Array(this.kernel ? this.kernel.length : 0);
    this.ring = 0;
    this.pos = 0;
    this.pending = new Float32Array(0);
    this.out = new Int16Array(1600);
    this.filled = 0;
    this.paused = false;
    this.droppedFrames = 0;
    this.packets = 0;
    this.inputFrames = 0;
    this.processCalls = 0;
    this.lastQuantum = 0;
    this.port.onmessage = (event) => {
      if (event.data && event.data.type === "pause") this.paused = Boolean(event.data.paused);
    };
  }

  emit(sample) {
    const clamped = Math.max(-1, Math.min(1, sample));
    this.out[this.filled] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    this.filled += 1;
    if (this.filled < this.out.length) return;
    const copy = this.out;
    this.out = new Int16Array(1600);
    this.filled = 0;
    this.packets += 1;
    this.port.postMessage({
      type: "pcm",
      pcm: copy.buffer,
      droppedFrames: this.droppedFrames,
      packets: this.packets,
      inputFrames: this.inputFrames,
      processCalls: this.processCalls,
      lastQuantum: this.lastQuantum,
    }, [copy.buffer]);
  }

  filter(sample) {
    const length = this.delay.length;
    this.delay[this.ring] = sample;
    this.ring += 1;
    if (this.ring === length) this.ring = 0;
    let acc = 0;
    let index = this.ring;
    const kernel = this.kernel;
    for (let tap = 0; tap < length; tap += 1) {
      acc += this.delay[index] * kernel[tap];
      index += 1;
      if (index === length) index = 0;
    }
    return acc;
  }

  consume(filtered) {
    const merged = new Float32Array(this.pending.length + filtered.length);
    merged.set(this.pending, 0);
    merged.set(filtered, this.pending.length);
    let pos = this.pos;
    while (pos + 1 < merged.length) {
      const left = Math.floor(pos);
      const fraction = pos - left;
      this.emit(merged[left] * (1 - fraction) + merged[left + 1] * fraction);
      pos += this.step;
    }
    const keepFrom = Math.max(0, Math.floor(pos));
    this.pending = merged.slice(keepFrom);
    this.pos = pos - keepFrom;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || !channels.length || !channels[0]) return true;
    const frames = channels[0].length;
    this.processCalls += 1;
    this.inputFrames += frames;
    this.lastQuantum = frames;
    if (this.paused) {
      this.droppedFrames += frames;
      return true;
    }
    const count = channels.length;
    if (this.passthrough && count === 1) {
      const channel = channels[0];
      for (let index = 0; index < frames; index += 1) this.emit(channel[index] || 0);
      return true;
    }
    const filtered = new Float32Array(frames);
    for (let index = 0; index < frames; index += 1) {
      let sum = 0;
      for (let channel = 0; channel < count; channel += 1) sum += channels[channel][index] || 0;
      const sample = sum / count;
      filtered[index] = this.passthrough ? sample : this.filter(sample);
    }
    if (this.passthrough) {
      for (let index = 0; index < frames; index += 1) this.emit(filtered[index]);
      return true;
    }
    this.consume(filtered);
    return true;
  }
}

registerProcessor("frogvoice-pcm-downsampler", PcmDownsampler);
