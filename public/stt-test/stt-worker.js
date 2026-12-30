// Loads the speech model once, keeps it on the device, and turns microphone audio into text.
// The only network requests here are downloads. Audio is never sent anywhere.
'use strict';
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const MODEL = 'https://huggingface.co/yfyeung/icefall-asr-gigaspeech2-th-zipformer-2024-06-20/resolve/main/exp/';
const FILES = [
  { key: 'encoder', size: 154671320, sha: '9ceb14519103b854bafb41b952ac0aaedc037825c9d5aa991a8849f93d8cfc7d' },
  { key: 'decoder', size: 1308690, sha: '08c81d3be3d55c5b54094267785ca90ceb397d76c79c68250c63f136a088a187' },
  { key: 'joiner', size: 1033417, sha: '6ee983924b39ed7d5a57a57963daeaaeafcfc2095f0eae5bb0446fbba34842cf' }
];
const TOTAL = FILES.reduce((n, f) => n + f.size, 0);
const STORE = 'servtalk-stt-th-1';
let live = null, resampler = null, rate = 0;

importScripts('stt-core.js', ORT + 'ort.wasm.min.js');
ort.env.wasm.wasmPaths = ORT;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

const hex = b => Array.from(new Uint8Array(b), x => x.toString(16).padStart(2, '0')).join('');

async function download(url, size, onBytes) {
  const buf = new Uint8Array(size);
  let at = 0, tries = 0;
  while (at < size) {
    try {
      const res = await fetch(url, at ? { headers: { Range: 'bytes=' + at + '-' } } : {});
      if (!res.ok) throw new Error('HTTP ' + res.status);
      if (at && res.status !== 206) { onBytes(-at); at = 0; }
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (at + value.length > size) throw new Error('size');
        buf.set(value, at); at += value.length; tries = 0; onBytes(value.length);
      }
      if (at < size) throw new Error('cut off');
    } catch (e) {
      if (e.message === 'size' || ++tries > 5) throw e;
      await new Promise(r => setTimeout(r, 1000 * tries)); // Continue from where the network dropped
    }
  }
  return buf;
}

async function getFile(f, onBytes) {
  const url = MODEL + f.key + '-epoch-12-avg-5.int8.onnx';
  let store = null;
  try { store = await caches.open(STORE); } catch (e) { /* Private browsing: works, but downloads every time */ }
  const hit = store && await store.match(url);
  if (hit) {
    const buf = new Uint8Array(await hit.arrayBuffer());
    if (buf.length === f.size) { onBytes(f.size); return { buf, cached: true }; }
    await store.delete(url);
  }
  const buf = await download(url, f.size, onBytes);
  if (hex(await crypto.subtle.digest('SHA-256', buf)) !== f.sha) throw new Error('checksum ' + f.key);
  if (store) { try { await store.put(url, new Response(buf)); } catch (e) { /* No space left: keep going */ } }
  return { buf, cached: false };
}

async function load() {
  let got = 0, cached = true;
  const t0 = performance.now(), sessions = {};
  const onBytes = n => { got += n; postMessage({ type: 'progress', got, total: TOTAL }); };
  const tokens = await (await fetch('tokens.txt')).text();
  for (const f of FILES) {
    const r = await getFile(f, onBytes);
    cached = cached && r.cached;
    if (f.key === 'encoder') postMessage({ type: 'preparing' });
    sessions[f.key] = await ort.InferenceSession.create(r.buf, {
      executionProviders: ['wasm'], enableCpuMemArena: false, enableMemPattern: false
    });
  }
  const rec = new SttCore.Recognizer(ort, sessions, tokens);
  await rec.transcribe(new Float32Array(16000)); // Warm up, so the first word is not slow
  live = new SttCore.Live(rec, m => postMessage(Object.assign({ type: 'text' }, m)));
  postMessage({ type: 'ready', cached, ms: performance.now() - t0, threads: ort.env.wasm.numThreads });
}

onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'load') await load();
    else if (m.type === 'start') { rate = m.rate; resampler = new SttCore.Resampler(rate); }
    else if (m.type === 'audio') { if (live && resampler) { live.push(resampler.push(m.pcm)); if (live.busy) live.busy.catch(fail); } }
    else if (m.type === 'stop') { resampler = null; await live.stop(); postMessage({ type: 'stopped' }); }
  } catch (err) { fail(err); }
};
function fail(err) { postMessage({ type: 'error', message: String((err && err.message) || err) }); }
