// ServTalk: Thai speech-to-text that runs entirely on the user's device.
// Shared by the web worker and by the Node test.
(function (root) {
  'use strict';
  const RATE = 16000, WIN = 400, HOP = 160, NFFT = 512, MELS = 80;

  // ---------- Kaldi-compatible log-mel features (what the model was trained on) ----------
  const win = new Float64Array(WIN);
  for (let i = 0; i < WIN; i++) win[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1)), 0.85);
  const mel = f => 1127 * Math.log(1 + f / 700);
  const filters = (() => {
    const lo = mel(20), hi = mel(RATE / 2 - 400), d = (hi - lo) / (MELS + 1), out = [];
    for (let m = 0; m < MELS; m++) {
      const l = lo + m * d, c = l + d, r = c + d, w = [];
      let first = -1;
      for (let k = 0; k < NFFT / 2; k++) {
        const x = mel((k * RATE) / NFFT);
        if (x > l && x < r) {
          if (first < 0) first = k;
          w.push(x <= c ? (x - l) / d : (r - x) / d);
        }
      }
      out.push({ first, w });
    }
    return out;
  })();
  const rev = new Uint16Array(NFFT), cosT = new Float64Array(NFFT / 2), sinT = new Float64Array(NFFT / 2);
  for (let i = 0; i < NFFT; i++) { let r = 0; for (let b = 0; b < 9; b++) if (i & (1 << b)) r |= 1 << (8 - b); rev[i] = r; }
  for (let i = 0; i < NFFT / 2; i++) { cosT[i] = Math.cos((2 * Math.PI * i) / NFFT); sinT[i] = -Math.sin((2 * Math.PI * i) / NFFT); }
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT), fr = new Float64Array(WIN);
  function fft() {
    for (let s = 2; s <= NFFT; s <<= 1) {
      const h = s >> 1, step = NFFT / s;
      for (let i = 0; i < NFFT; i += s) for (let j = 0; j < h; j++) {
        const c = cosT[j * step], n = sinT[j * step], a = i + j, b = a + h;
        const xr = re[b] * c - im[b] * n, xi = re[b] * n + im[b] * c;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
      }
    }
  }
  function fbank(pcm) {
    const n = pcm.length, T = Math.floor((n + HOP / 2) / HOP), out = new Float32Array(T * MELS);
    for (let t = 0; t < T; t++) {
      const start = t * HOP + HOP / 2 - WIN / 2;
      let mean = 0;
      for (let i = 0; i < WIN; i++) {
        let k = start + i;
        while (k < 0 || k >= n) k = k < 0 ? -k - 1 : 2 * n - 1 - k; // Mirror at the edges
        mean += fr[i] = pcm[k];
      }
      mean /= WIN;
      for (let i = 0; i < WIN; i++) fr[i] -= mean;
      for (let i = WIN - 1; i > 0; i--) fr[i] -= 0.97 * fr[i - 1];
      fr[0] -= 0.97 * fr[0];
      im.fill(0);
      for (let i = 0; i < NFFT; i++) re[rev[i]] = i < WIN ? fr[i] * win[i] : 0;
      fft();
      for (let m = 0; m < MELS; m++) {
        const { first, w } = filters[m];
        let e = 0;
        for (let i = 0; i < w.length; i++) { const k = first + i; e += w[i] * (re[k] * re[k] + im[k] * im[k]); }
        out[t * MELS + m] = Math.log(Math.max(e, 1.1920929e-7));
      }
    }
    return { data: out, frames: T };
  }

  // ---------- Transducer, greedy search ----------
  class Recognizer {
    constructor(ort, s, tokensText) {
      this.ort = ort; this.s = s; this.dec = new Map();
      this.tokens = tokensText.split('\n').filter(Boolean).map(l => l.slice(0, l.lastIndexOf(' ')));
    }
    async context(a, b) {
      const key = a * 4096 + b;
      let v = this.dec.get(key);
      if (!v) {
        const y = new this.ort.Tensor('int64', BigInt64Array.from([BigInt(a), BigInt(b)]), [1, 2]);
        v = (await this.s.decoder.run({ y })).decoder_out;
        if (this.dec.size > 2000) this.dec.clear();
        this.dec.set(key, v);
      }
      return v;
    }
    async transcribe(pcm) {
      const pad = new Float32Array(pcm.length + 4800); // A short tail lets the last word come out
      pad.set(pcm);
      const { data, frames } = fbank(pad), T = this.ort.Tensor;
      const o = await this.s.encoder.run({
        x: new T('float32', data, [1, frames, MELS]),
        x_lens: new T('int64', BigInt64Array.from([BigInt(frames)]), [1])
      });
      const D = o.encoder_out.dims[2], N = Number(o.encoder_out_lens.data[0]), enc = o.encoder_out.data;
      let a = 0, b = 0, d = await this.context(0, 0);
      const ids = [];
      for (let t = 0; t < N; t++) {
        const e = new T('float32', enc.slice(t * D, (t + 1) * D), [1, D]);
        const l = (await this.s.joiner.run({ encoder_out: e, decoder_out: d })).logit.data;
        let k = 0;
        for (let i = 1; i < l.length; i++) if (l[i] > l[k]) k = i;
        if (k !== 0 && this.tokens[k] !== '<unk>') { ids.push(k); a = b; b = k; d = await this.context(a, b); }
      }
      return this.text(ids);
    }
    text(ids) {
      return ids.map(i => this.tokens[i]).join('').replace(/\u2581/g, ' ')
        .replace(/\u0E4D([\u0E48-\u0E4B]?)\u0E32/g, '$1\u0E33') // Join the two halves of sara am
        .replace(/[\u0E50-\u0E59]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x0E20)) // Thai digits to 0-9
        .trim();
    }
  }

  // ---------- Sample-rate conversion to 16 kHz, continuous across chunks ----------
  class Resampler {
    constructor(from) {
      this.step = from / RATE; this.pos = 0; this.buf = new Float32Array(0);
      this.cut = Math.min(1, RATE / from) * 0.92; this.half = Math.ceil(12 / this.cut);
    }
    push(x) {
      if (this.step === 1) return x;
      const b = new Float32Array(this.buf.length + x.length);
      b.set(this.buf); b.set(x, this.buf.length);
      const out = [], { half, cut } = this;
      let p = this.pos;
      for (; p + half < b.length; p += this.step) {
        const i0 = Math.max(0, Math.ceil(p - half)), i1 = Math.floor(p + half);
        let s = 0;
        for (let i = i0; i <= i1; i++) {
          const u = i - p, v = Math.PI * u * cut;
          s += b[i] * (Math.abs(v) < 1e-6 ? 1 : Math.sin(v) / v) * (0.5 + 0.5 * Math.cos((Math.PI * u) / (half + 1)));
        }
        out.push(s * cut);
      }
      const drop = Math.max(0, Math.floor(p) - half);
      this.buf = b.slice(drop); this.pos = p - drop;
      return Float32Array.from(out);
    }
  }

  // ---------- Splits live audio into phrases and re-reads the current phrase as it grows ----------
  class Live {
    constructor(rec, emit, o = {}) {
      this.rec = rec; this.emit = emit;
      this.o = Object.assign({ every: 0.4, silence: 0.7, max: 8, yield: true, pre: 0.4 }, o);
      this.buf = new Float32Array(0); this.levels = []; this.loud = []; this.rest = new Float32Array(0);
      this.noise = 0.003; this.talking = false; this.voiced = 0; this.quiet = 0; this.decoded = 0; this.busy = null; this.id = 0;
    }
    push(x) { // 16 kHz
      const all = new Float32Array(this.rest.length + x.length);
      all.set(this.rest); all.set(x, this.rest.length);
      const F = 320, n = Math.floor(all.length / F);
      this.rest = all.slice(n * F);
      const nb = new Float32Array(this.buf.length + n * F);
      nb.set(this.buf); nb.set(all.subarray(0, n * F), this.buf.length); this.buf = nb;
      for (let f = 0; f < n; f++) {
        let e = 0;
        for (let i = 0; i < F; i++) { const v = all[f * F + i]; e += v * v; }
        e = Math.sqrt(e / F); this.levels.push(e);
        this.noise = e < this.noise ? this.noise * 0.9 + e * 0.1 : Math.min(0.03, this.noise * (this.talking ? 1.0005 : 1.01));
        const loud = e > Math.max(0.004, this.noise * 2.5);
        this.loud.push(loud);
        this.voiced = loud ? this.voiced + 1 : 0;
        this.quiet = loud ? 0 : this.quiet + 1;
        if (!this.talking && this.voiced >= 4) this.talking = true;
      }
      if (!this.talking) this.keep(this.o.pre);
      this.kick();
    }
    keep(sec) {
      const k = Math.round(sec * 50);
      if (this.levels.length > k) { this.levels = this.levels.slice(-k); this.loud = this.loud.slice(-k); this.buf = this.buf.slice(-k * 320); }
    }
    kick() { if (!this.busy && this.talking) this.busy = this.loop().finally(() => { this.busy = null; }); }
    async loop() {
      while (this.talking) {
        // Let audio that arrived during the last round in first, or the text falls behind the voice
        if (this.o.yield) await new Promise(r => setTimeout(r, 5));
        const len = this.buf.length / RATE;
        let end = 0;
        if (this.stopping || this.quiet >= this.o.silence * 50) end = this.levels.length;
        else if (len >= this.o.max) { // Too long: cut at the quietest moment of the last 3 seconds
          const from = Math.round((this.o.max - 3) * 50), to = Math.round(this.o.max * 50);
          let best = Infinity;
          for (let i = from; i < to - 5; i++) {
            let s = 0; for (let j = 0; j < 5; j++) s += this.levels[i + j];
            if (s < best) { best = s; end = i + 2; }
          }
        } else if (this.buf.length - this.decoded < this.o.every * RATE) return;
        const heard = (end ? this.loud.slice(0, end) : this.loud).filter(Boolean).length / 50;
        const part = this.buf.slice(0, end ? end * 320 : undefined), t0 = performance.now();
        if (end) {
          this.buf = this.buf.slice(end * 320); this.levels = this.levels.slice(end); this.loud = this.loud.slice(end); this.decoded = 0;
          if (this.quiet >= this.o.silence * 50 || this.stopping) { this.talking = false; this.voiced = 0; }
        } else this.decoded = part.length;
        const id = this.id; if (end) this.id++;
        // A click or a cough is not speech, and the model invents words for it
        const text = heard < 0.3 ? '' : await this.rec.transcribe(part);
        this.emit({ id, text, final: !!end, audio: part.length / RATE, ms: performance.now() - t0 });
      }
    }
    async stop() {
      this.stopping = true;
      while (this.busy) await this.busy;
      if (this.talking) { this.kick(); await this.busy; }
      this.stopping = false; this.talking = false;
      this.buf = new Float32Array(0); this.levels = []; this.loud = []; this.rest = new Float32Array(0); this.decoded = 0; this.voiced = this.quiet = 0;
    }
  }
  root.SttCore = { fbank, Recognizer, Resampler, Live, RATE };
})(typeof self !== 'undefined' ? self : globalThis);
