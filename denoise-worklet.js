// Keeps human voice and removes everything else, on this device only (no audio leaves the page here).
// Runs RNNoise (https://github.com/xiph/rnnoise, BSD-3-Clause) using rnnoise.wasm built by
// https://github.com/jitsi/rnnoise-wasm (Apache-2.0). RNNoise needs 48 kHz audio in 480-sample frames.
const FRAME = 480;
const RING = 4096;
const LISTEN_FRAMES = 10; // The command listener gets 100 ms at a time

// Low-pass filter for going from 48 kHz to 16 kHz
const TAPS = 31;
const LOWPASS = Float32Array.from({ length: TAPS }, function (_, i) {
  const k = i - (TAPS - 1) / 2;
  return (k ? Math.sin(Math.PI * k / 3) / (Math.PI * k) : 1 / 3) * (0.54 + 0.46 * Math.cos(2 * Math.PI * k / (TAPS - 1)));
});

class DenoiseProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    let memory;
    const instance = new WebAssembly.Instance(options.processorOptions.module, {
      a: {
        a: function () { return 0; }, // memory growth: not needed for one stream
        b: function (dest, src, n) { new Uint8Array(memory.buffer).copyWithin(dest, src, src + n); }
      }
    });
    // Export names are minified by the wasm build
    const x = instance.exports;
    memory = x.c;
    x.d(); // static constructors
    this.processFrame = x.j;
    this.state = x.f(0); // rnnoise_create
    this.ptr = x.g(FRAME * 4); // malloc
    this.frame = new Float32Array(memory.buffer, this.ptr, FRAME);
    this.filled = 0;
    this.input = new Float32Array(FRAME);
    this.ring = new Float32Array(RING);
    this.readPos = 0;
    this.writePos = FRAME; // one frame of head start so output never runs dry
    this.voicePeak = 0;
    this.framesSincePost = 0;
    this.stopped = false;
    this.listen = options.processorOptions.listen === true;
    this.history = new Float32Array(TAPS - 1 + FRAME);
    this.heard = [];
    this.voices = [];
    this.port.onmessage = () => {
      this.stopped = true;
      x.h(this.state); // rnnoise_destroy
      x.i(this.ptr); // free
    };
  }

  collect(voice) {
    const h = this.history;
    h.copyWithin(0, FRAME);
    for (let k = 0; k < FRAME; k++) h[TAPS - 1 + k] = this.frame[k] / 32768;
    const out = new Float32Array(FRAME / 3);
    for (let i = 0; i < out.length; i++) {
      let sum = 0;
      for (let k = 0; k < TAPS; k++) sum += LOWPASS[k] * h[i * 3 + k];
      out[i] = sum;
    }
    this.heard.push(out);
    this.voices.push(voice);
    if (this.heard.length === LISTEN_FRAMES) {
      this.port.postMessage({ frames: this.heard, voices: this.voices });
      this.heard = [];
      this.voices = [];
    }
  }

  process(inputs, outputs) {
    if (this.stopped) return false;
    const input = inputs[0][0];
    const output = outputs[0][0];
    for (let i = 0; i < output.length; i++) {
      this.input[this.filled++] = input ? input[i] : 0;
      if (this.filled === FRAME) {
        this.filled = 0;
        for (let k = 0; k < FRAME; k++) this.frame[k] = this.input[k] * 32768;
        const voice = this.processFrame(this.state, this.ptr, this.ptr);
        for (let k = 0; k < FRAME; k++) {
          this.ring[this.writePos] = this.frame[k] / 32768;
          this.writePos = (this.writePos + 1) % RING;
        }
        if (this.listen) this.collect(voice);
        this.voicePeak = Math.max(this.voicePeak, voice);
        if (!this.listen && ++this.framesSincePost >= 2) {
          this.port.postMessage(this.voicePeak);
          this.voicePeak = 0;
          this.framesSincePost = 0;
        }
      }
      output[i] = this.ring[this.readPos];
      this.readPos = (this.readPos + 1) % RING;
    }
    return true;
  }
}

registerProcessor('denoise', DenoiseProcessor);
