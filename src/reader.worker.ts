// Handwriting → LaTeX with screen2tex (ONNX, int8) on onnxruntime-web (wasm, multi-threaded).
// Preprocessing follows the model card exactly (incl. Pillow's bilinear resampling), so the
// results match the reference implementation.
import * as ort from 'onnxruntime-web/wasm';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import mjsUrl from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';

export type ReaderRequest =
  | { id: number; op: 'load'; base: string }
  | { id: number; op: 'read'; png: ArrayBuffer }
  | { id: number; op: 'cached' }
  | { id: number; op: 'clear' };
export type ReaderReply =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string }
  | { id: -1; progress: number; label: string };

ort.env.wasm.wasmPaths = { wasm: wasmUrl, mjs: mjsUrl };
ort.env.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 4);
ort.env.wasm.proxy = false;
ort.env.logLevel = 'error';

const CACHE = 'quickmath-reader';
const FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'vocab.json', 'student_onnx.json'];

let enc: ort.InferenceSession | null = null;
let dec: ort.InferenceSession | null = null;
let vocab: string[] = [];
let L = 4, H = 6, D = 64;
let loadedBase = '';

const progress = (p: number, label: string) => postMessage({ id: -1, progress: p, label } satisfies ReaderReply);

/** Fetch with the Cache API: later visits (and offline use) skip the download. */
async function fetchCached(url: string, onBytes: (n: number, total: number) => void): Promise<ArrayBuffer> {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(url);
  if (hit) { const b = await hit.arrayBuffer(); onBytes(b.byteLength, b.byteLength); return b; }
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}): ${url.split('/').pop()}`);
  const total = +(res.headers.get('content-length') ?? 0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); n += value.length; onBytes(n, total || n);
  }
  const buf = new Uint8Array(n);
  let o = 0; for (const p of parts) { buf.set(p, o); o += p.length; }
  await cache.put(url, new Response(buf, { headers: { 'content-type': 'application/octet-stream' } }));
  return buf.buffer;
}

async function load(base: string) {
  if (enc && loadedBase === base) return;
  enc = dec = null;
  const loaded = new Map<string, number>(), totals = new Map<string, number>();
  const report = () => {
    const t = [...totals.values()].reduce((a, b) => a + b, 0), l = [...loaded.values()].reduce((a, b) => a + b, 0);
    progress(t ? l / t : 0, `Downloading reader ${(l / 1e6).toFixed(0)} / ${(t / 1e6).toFixed(0)} MB`);
  };
  const bufs = await Promise.all(FILES.map((f) => fetchCached(base + f, (n, t) => { loaded.set(f, n); totals.set(f, t); report(); })));
  progress(1, 'Starting reader…');
  const cfg = JSON.parse(new TextDecoder().decode(bufs[3]));
  L = cfg.layers ?? 4; H = cfg.heads ?? 6; D = cfg.d_head ?? 64;
  const v = JSON.parse(new TextDecoder().decode(bufs[2]));
  vocab = Array.isArray(v) ? v : v.tokens;
  const opts: ort.InferenceSession.SessionOptions = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  enc = await ort.InferenceSession.create(new Uint8Array(bufs[0]), opts);
  dec = await ort.InferenceSession.create(new Uint8Array(bufs[1]), opts);
  loadedBase = base;
}

// ---------------------------------------------------------------- preprocessing
/** Pillow's bilinear resize (separable, antialiased, 8-bit rounding between passes) on a gray image. */
function resizeBilinear(src: Float64Array, w: number, h: number, nw: number, nh: number): Float64Array {
  const pass = (inp: Float64Array, iw: number, ih: number, ow: number, horizontal: boolean) => {
    const inLen = horizontal ? iw : ih, outLen = ow;
    const scale = inLen / outLen, fs = Math.max(scale, 1), support = 1 * fs;
    const lines = horizontal ? ih : iw;
    const out = new Float64Array(horizontal ? ow * ih : iw * ow);
    for (let i = 0; i < outLen; i++) {
      const center = (i + 0.5) * scale;
      const x0 = Math.max(0, Math.floor(center - support + 0.5)), x1 = Math.min(inLen, Math.floor(center + support + 0.5));
      const ws: number[] = []; let sum = 0;
      for (let x = x0; x < x1; x++) { const t = Math.abs((x - center + 0.5) / fs); const wgt = t < 1 ? 1 - t : 0; ws.push(wgt); sum += wgt; }
      for (let k = 0; k < ws.length; k++) ws[k] /= sum || 1;
      for (let l = 0; l < lines; l++) {
        let acc = 0;
        for (let k = 0; k < ws.length; k++) acc += ws[k] * (horizontal ? inp[l * iw + x0 + k] : inp[(x0 + k) * iw + l]);
        const v = Math.min(255, Math.max(0, Math.round(acc)));
        if (horizontal) out[l * ow + i] = v; else out[i * iw + l] = v;
      }
    }
    return out;
  };
  const tmp = nw === w ? src : pass(src, w, h, nw, true);
  return nh === h ? tmp : pass(tmp, nw, h, nh, false);
}

async function prep(png: ArrayBuffer): Promise<ort.Tensor> {
  const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const cv = new OffscreenCanvas(bmp.width, bmp.height);
  const cx = cv.getContext('2d')!;
  cx.drawImage(bmp, 0, 0);
  const W = bmp.width, Hh = bmp.height;
  const px = cx.getImageData(0, 0, W, Hh).data;
  let g = new Float64Array(W * Hh);
  for (let i = 0; i < W * Hh; i++) g[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
  // background: median border pixel
  const border: number[] = [];
  for (let x = 0; x < W; x++) border.push(g[x], g[(Hh - 1) * W + x]);
  for (let y = 0; y < Hh; y++) border.push(g[y * W], g[y * W + W - 1]);
  border.sort((a, b) => a - b);
  const n = border.length, bg = n % 2 ? border[(n - 1) / 2] : (border[n / 2 - 1] + border[n / 2]) / 2;
  // crop to ink: 4×4 blocks
  const hb = Math.floor(Hh / 4), wb = Math.floor(W / 4);
  let y0 = Infinity, y1 = -1, x0 = Infinity, x1 = -1;
  for (let by = 0; by < hb; by++) for (let bx = 0; bx < wb; bx++) {
    let s = 0, mx = 0;
    for (let dy = 0; dy < 4; dy++) for (let dx = 0; dx < 4; dx++) { const d = Math.abs(g[(by * 4 + dy) * W + bx * 4 + dx] - bg); s += d; if (d > mx) mx = d; }
    if (s / 16 > 16 || mx > 48) { y0 = Math.min(y0, by); y1 = Math.max(y1, by); x0 = Math.min(x0, bx); x1 = Math.max(x1, bx); }
  }
  let w = W, h = Hh;
  if (y1 >= 0) {
    let Y0 = y0 * 4, Y1 = (y1 + 1) * 4, X0 = x0 * 4, X1 = (x1 + 1) * 4;
    const m = Math.floor(0.1 * Math.min(Y1 - Y0, X1 - X0) + 2);
    Y0 = Math.max(0, Y0 - m); X0 = Math.max(0, X0 - m); Y1 = Math.min(Hh, Y1 + m); X1 = Math.min(W, X1 + m);
    const c = new Float64Array((Y1 - Y0) * (X1 - X0));
    for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) c[(y - Y0) * (X1 - X0) + x - X0] = g[y * W + x];
    g = c; w = X1 - X0; h = Y1 - Y0;
  }
  for (let i = 0; i < g.length; i++) g[i] = Math.min(255, Math.max(0, Math.round(g[i])));
  let s = Math.min(Math.sqrt(80000 / (w * h)), 3);
  if (h * s < 32) s = 32 / h;
  if (w * s > 1600) s = 1600 / w;
  const nw = Math.max(1, Math.round(w * s)), nh = Math.max(1, Math.round(h * s));
  const r = resizeBilinear(g, w, h, nw, nh);
  const W2 = Math.ceil(nw / 16) * 16, H2 = Math.ceil(nh / 16) * 16;
  const out = new Float32Array(W2 * H2).fill(Math.round(bg) / 127.5 - 1);
  for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) out[y * W2 + x] = r[y * nw + x] / 127.5 - 1;
  return new ort.Tensor('float32', out, [1, 1, H2, W2]);
}

// ---------------------------------------------------------------- decoding
function detok(ids: number[]): string {
  let s = '';
  let bytes: number[] = [];
  const flush = () => { if (bytes.length) { s += new TextDecoder().decode(new Uint8Array(bytes)); bytes = []; } };
  for (const id of ids) {
    const t = vocab[id] ?? '';
    const m = /^<0x([0-9A-Fa-f]{2})>$/.exec(t);
    if (m) { bytes.push(parseInt(m[1], 16)); continue; }
    flush();
    const tok = t === '<sp>' ? ' ' : t;
    if (/\\[A-Za-z]+$/.test(s) && /^[A-Za-z]/.test(tok)) s += ' ';
    s += tok;
  }
  flush();
  return s.trim();
}

/** Stop runaway output: a short unit repeated many times. */
function looping(ids: number[]): boolean {
  if (ids.length < 128 || ids.length % 32) return false;
  for (let u = 1; u <= 32; u++) {
    const reps = Math.floor(Math.min(ids.length, 256) / u);
    if (reps < 4) break;
    let ok = true;
    for (let k = ids.length - u * reps; k < ids.length - u && ok; k++) if (ids[k] !== ids[k + u]) ok = false;
    if (ok) return true;
  }
  return false;
}

async function read(png: ArrayBuffer) {
  if (!enc || !dec) throw new Error('The reader is not loaded');
  const t0 = performance.now();
  const img = await prep(png);
  const cross = await enc.run({ img });
  const feeds: Record<string, ort.Tensor> = {};
  for (const [k, v] of Object.entries(cross)) feeds[k] = v;
  for (let i = 0; i < L; i++) for (const kv of ['k', 'v']) feeds[`past_${kv}${i}`] = new ort.Tensor('float32', new Float32Array(0), [1, H, 0, D]);
  const out: number[] = [];
  let next = 1; // <bos>
  for (let step = 0; step < 512; step++) {
    feeds.ids = new ort.Tensor('int64', BigInt64Array.from([BigInt(next)]), [1, 1]);
    const r = await dec.run(feeds);
    const logits = r.logits.data as Float32Array;
    const V = r.logits.dims[2];
    const base = (r.logits.dims[1] - 1) * V;
    let best = 0, bv = -Infinity;
    for (let j = 0; j < V; j++) if (logits[base + j] > bv) { bv = logits[base + j]; best = j; }
    for (let i = 0; i < L; i++) for (const kv of ['k', 'v']) feeds[`past_${kv}${i}`] = r[`present_${kv}${i}`];
    if (best === 2) break; // <eos>
    out.push(best); next = best;
    if (looping(out)) break;
  }
  return { text: detok(out), ms: performance.now() - t0 };
}

async function cachedBytes() {
  const cache = await caches.open(CACHE);
  let n = 0;
  for (const req of await cache.keys()) { const r = await cache.match(req); if (r) n += (await r.arrayBuffer()).byteLength; }
  return n;
}

self.onmessage = async (e: MessageEvent<ReaderRequest>) => {
  const m = e.data;
  try {
    let result: unknown = null;
    if (m.op === 'load') await load(m.base);
    else if (m.op === 'read') result = await read(m.png);
    else if (m.op === 'cached') result = await cachedBytes();
    else if (m.op === 'clear') { enc = dec = null; loadedBase = ''; await caches.delete(CACHE); }
    postMessage({ id: m.id, ok: true, result } satisfies ReaderReply);
  } catch (err) {
    postMessage({ id: m.id, ok: false, error: err instanceof Error ? err.message : String(err) } satisfies ReaderReply);
  }
};
