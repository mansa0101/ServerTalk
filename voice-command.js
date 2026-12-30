// Listens for two spoken commands that the user recorded in their own voice.
// Everything here runs on the device: no model download, no network, no audio kept
// except the numeric voice patterns saved in this browser.
(function (root) {
  'use strict';

  const RATE = 16000;
  const WIN = 400;            // 25 ms
  const HOP = 160;            // 10 ms
  const FFT = 512;
  const MELS = 26;
  const CEPS = 12;
  const STEP = 2;             // Keep every second frame (20 ms) for matching

  const hann = Float32Array.from({ length: WIN }, function (_, i) {
    return 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (WIN - 1));
  });

  const melBank = (function () {
    const mel = function (f) { return 2595 * Math.log10(1 + f / 700); };
    const inv = function (m) { return 700 * (Math.pow(10, m / 2595) - 1); };
    const lo = mel(120), hi = mel(7000), bank = [];
    const pts = Array.from({ length: MELS + 2 }, function (_, i) {
      return inv(lo + (hi - lo) * i / (MELS + 1)) * FFT / RATE;
    });
    for (let m = 1; m <= MELS; m++) {
      const row = [];
      for (let k = Math.ceil(pts[m - 1]); k <= Math.floor(pts[m + 1]); k++) {
        const w = k <= pts[m] ? (k - pts[m - 1]) / (pts[m] - pts[m - 1]) : (pts[m + 1] - k) / (pts[m + 1] - pts[m]);
        if (w > 0) row.push([k, w]);
      }
      bank.push(row);
    }
    return bank;
  })();

  function fftPower(re, im, out) {
    for (let i = 1, j = 0; i < FFT; i++) {
      let bit = FFT >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; }
    }
    for (let len = 2; len <= FFT; len <<= 1) {
      const half = len >> 1, ang = -2 * Math.PI / len;
      for (let k = 0; k < half; k++) {
        const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
        for (let i = k; i < FFT; i += len) {
          const j = i + half;
          const xr = re[j] * wr - im[j] * wi, xi = re[j] * wi + im[j] * wr;
          re[j] = re[i] - xr; im[j] = im[i] - xi;
          re[i] += xr; im[i] += xi;
        }
      }
    }
    for (let k = 0; k <= FFT / 2; k++) out[k] = re[k] * re[k] + im[k] * im[k];
  }

  // Speech samples (16 kHz) -> normalized cepstra with their rate of change
  function features(x) {
    const n = Math.floor((x.length - WIN) / HOP) + 1;
    if (n < 20) return null;
    const re = new Float64Array(FFT), im = new Float64Array(FFT), pw = new Float64Array(FFT / 2 + 1);
    const cep = [];
    for (let t = 0; t < n; t++) {
      re.fill(0); im.fill(0);
      const o = t * HOP;
      for (let i = 0; i < WIN; i++) re[i] = (x[o + i] - (o + i ? 0.97 * x[o + i - 1] : 0)) * hann[i];
      fftPower(re, im, pw);
      const logs = melBank.map(function (row) {
        let e = 1e-7;
        for (let i = 0; i < row.length; i++) e += pw[row[i][0]] * row[i][1];
        return Math.log(e);
      });
      const c = new Float32Array(CEPS);
      for (let q = 1; q <= CEPS; q++) {
        let s = 0;
        for (let m = 0; m < MELS; m++) s += logs[m] * Math.cos(Math.PI * q * (m + 0.5) / MELS);
        c[q - 1] = s;
      }
      cep.push(c);
    }
    for (let q = 0; q < CEPS; q++) {
      let mean = 0, sq = 0;
      for (let t = 0; t < n; t++) mean += cep[t][q];
      mean /= n;
      for (let t = 0; t < n; t++) sq += (cep[t][q] - mean) * (cep[t][q] - mean);
      const sd = Math.sqrt(sq / n) || 1;
      for (let t = 0; t < n; t++) cep[t][q] = (cep[t][q] - mean) / sd;
    }
    const out = [];
    for (let t = 0; t < n; t += STEP) {
      const a = cep[Math.max(0, t - 2)], b = cep[Math.min(n - 1, t + 2)];
      const v = new Float32Array(CEPS * 2);
      let norm = 0;
      for (let q = 0; q < CEPS; q++) {
        v[q] = cep[t][q];
        v[CEPS + q] = (b[q] - a[q]) * 0.7;
        norm += v[q] * v[q] + v[CEPS + q] * v[CEPS + q];
      }
      norm = Math.sqrt(norm) || 1;
      for (let q = 0; q < v.length; q++) v[q] /= norm;
      out.push(v);
    }
    return out;
  }

  // Dynamic time warping. Returns the average mismatch along the best alignment (0 = identical)
  // and the mismatch at each frame of b, or null when the lengths are too different.
  function align(a, b) {
    const n = a.length, m = b.length;
    if (Math.max(n, m) / Math.min(n, m) > 1.7) return null;
    const band = Math.max(12, Math.abs(n - m) + Math.round(Math.max(n, m) * 0.15));
    const w = m + 1;
    const D = new Float32Array((n + 1) * w).fill(Infinity);
    const C = new Float32Array((n + 1) * w);
    D[0] = 0;
    for (let i = 1; i <= n; i++) {
      const mid = Math.round(i * m / n);
      for (let j = Math.max(1, mid - band); j <= Math.min(m, mid + band); j++) {
        const p = a[i - 1], q = b[j - 1];
        let dot = 0;
        for (let k = 0; k < p.length; k++) dot += p[k] * q[k];
        const c = 1 - dot, at = i * w + j;
        C[at] = c;
        D[at] = Math.min(D[at - w - 1] + 2 * c, D[at - w] + c, D[at - 1] + c);
      }
    }
    const sum = new Float32Array(m), cnt = new Float32Array(m);
    for (let i = n, j = m; i > 0 && j > 0;) {
      const at = i * w + j;
      sum[j - 1] += C[at];
      cnt[j - 1]++;
      const diag = D[at - w - 1] + C[at];
      const up = D[at - w], left = D[at - 1];
      if (diag <= up && diag <= left) { i--; j--; } else if (up < left) i--; else j--;
    }
    for (let j = 0; j < m; j++) sum[j] = cnt[j] ? sum[j] / cnt[j] : 1;
    return { distance: D[n * w + m] / (n + m), perFrame: sum };
  }

  function meanProfile(template, others) {
    const out = new Float32Array(template.length);
    let used = 0;
    others.forEach(function (o) {
      const r = o === template ? null : align(o, template);
      if (!r) return;
      used++;
      for (let j = 0; j < out.length; j++) out[j] += r.perFrame[j];
    });
    for (let j = 0; j < out.length; j++) out[j] /= used || 1;
    return out;
  }

  // "on" and "off" are one short word inside two long, equal phrases. Weight each frame by how
  // much the two commands differ there, so that word decides instead of the shared part.
  function weightsFor(template, own, other) {
    const same = meanProfile(template, own), diff = meanProfile(template, other);
    const raw = diff.map(function (d, j) { return Math.max(0, d - same[j]); });
    const w = raw.map(function (_, j) {
      let s = 0;
      for (let k = -3; k <= 3; k++) s += raw[Math.min(raw.length - 1, Math.max(0, j + k))];
      return s * s;
    });
    const total = w.reduce(function (x, y) { return x + y; }, 0) || 1;
    return w.map(function (x) { return x / total; });
  }

  const LIMIT = 0.51;         // Own commands measured up to 0.51 in noise, other sentences 0.52 and up
  const MARGIN = 0.02;        // Closer than this between "on" and "off": do nothing

  // recordings: { on: [features...], off: [features...] }
  function train(recordings) {
    const model = { on: [], off: [] };
    ['on', 'off'].forEach(function (cmd) {
      const own = recordings[cmd], other = recordings[cmd === 'on' ? 'off' : 'on'];
      own.forEach(function (t) {
        model[cmd].push({ frames: t, weights: weightsFor(t, own, other) });
      });
    });
    model.limit = LIMIT;
    return model;
  }

  function score(frames, templates) {
    const res = templates.map(function (t) {
      const r = align(frames, t.frames);
      if (!r) return { distance: 9, key: 9 };
      let key = 0;
      for (let j = 0; j < t.weights.length; j++) key += r.perFrame[j] * t.weights[j];
      return { distance: r.distance, key: key };
    });
    const two = function (name) {
      const v = res.map(function (r) { return r[name]; }).sort(function (x, y) { return x - y; });
      return v.length > 1 ? (v[0] + v[1]) / 2 : v[0];
    };
    return { distance: two('distance'), key: two('key') };
  }

  // Returns { command: 'on' | 'off' | '', distance }
  function classify(frames, model) {
    if (!frames) return { command: '', distance: 9 };
    const on = score(frames, model.on), off = score(frames, model.off);
    const distance = Math.min(on.distance, off.distance);
    const gap = off.key - on.key;
    let command = '';
    if (distance <= model.limit && Math.abs(gap) >= MARGIN) command = gap > 0 ? 'on' : 'off';
    return { command: command, distance: distance, gap: gap };
  }

  function level(x) {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * x[i];
    return Math.sqrt(s / x.length);
  }

  // Drops the quiet edges so every recording starts and ends at the voice
  function trim(frames) {
    const e = frames.map(level), top = Math.max.apply(null, e) * 0.05;
    let a = 0, b = e.length - 1;
    while (a < b && e[a] < top) a++;
    while (b > a && e[b] < top) b--;
    const part = frames.slice(Math.max(0, a - 3), b + 4);
    const out = new Float32Array(part.length * HOP);
    part.forEach(function (f, i) { out.set(f, i * HOP); });
    return out;
  }

  const PREROLL = 25;         // Frames of 10 ms kept from before the voice was detected
  const END_SILENCE = 50;
  const MIN_FRAMES = 60;
  const MAX_FRAMES = 500;

  // Cuts a stream of 10 ms frames into separate utterances. onUtterance(samples) gets each one
  // between 0.6 and 5 s long; longer talk is not a command and is dropped.
  function createSegmenter(onUtterance) {
    let buf = [], speaking = false, quiet = 0, run = 0, voiced = 0;
    return function (frame, voice) {
      const isVoice = voice >= (speaking ? 0.4 : 0.6) && level(frame) > 0.002;
      if (buf.length <= MAX_FRAMES) buf.push(frame);
      if (!speaking) {
        run = isVoice ? run + 1 : 0;
        if (buf.length > PREROLL) buf.shift();
        if (run >= 3) { speaking = true; quiet = 0; voiced = run; }
        return;
      }
      if (isVoice) { voiced++; quiet = 0; } else quiet++;
      if (quiet < END_SILENCE) return;
      const done = buf;
      buf = []; speaking = false; run = 0;
      if (voiced >= MIN_FRAMES * 0.6 && done.length <= MAX_FRAMES) onUtterance(trim(done));
    };
  }

  // Recordings are stored as patterns, from which the voice cannot be played back
  function pack(recordings) {
    const enc = function (frames) {
      let bin = '';
      frames.forEach(function (v) { v.forEach(function (x) { bin += String.fromCharCode(Math.round(x * 127) + 128); }); });
      return btoa(bin);
    };
    return JSON.stringify({ v: 1, on: recordings.on.map(enc), off: recordings.off.map(enc) });
  }

  function unpack(text) {
    const dim = CEPS * 2;
    const dec = function (b64) {
      const bin = atob(b64), out = [];
      for (let i = 0; i + dim <= bin.length; i += dim) {
        out.push(Float32Array.from({ length: dim }, function (_, k) { return (bin.charCodeAt(i + k) - 128) / 127; }));
      }
      return out;
    };
    try {
      const d = JSON.parse(text);
      if (!d || d.v !== 1 || !d.on.length || !d.off.length) return null;
      return { on: d.on.map(dec), off: d.off.map(dec) };
    } catch (e) {
      return null;
    }
  }

  // Do two recordings sound like the same phrase?
  function matches(a, b) {
    const r = align(a, b);
    return !!r && r.distance <= LIMIT;
  }

  root.VoiceCommand = { RATE: RATE, features: features, train: train, classify: classify, matches: matches,
    createSegmenter: createSegmenter, pack: pack, unpack: unpack
  };
})(typeof window !== 'undefined' ? window : globalThis);
