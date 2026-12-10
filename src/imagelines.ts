// Line splitting for an image without strokes (an older card, an imported picture): connected
// blobs of ink stand in for strokes, then the same splitter as for strokes is used.
import { splitLines, type Ink } from './lines';

interface Blob extends Ink { pixels: number[] }

/** Split a black-on-white PNG into `k` line images (PNG bytes), or null. */
export async function splitImageLines(png: ArrayBuffer, k: number, expected: number[]): Promise<ArrayBuffer[] | null> {
  const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));
  const W = bmp.width, H = bmp.height;
  const cv = new OffscreenCanvas(W, H);
  const cx = cv.getContext('2d')!;
  cx.drawImage(bmp, 0, 0);
  const px = cx.getImageData(0, 0, W, H).data;
  const ink = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) ink[i] = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2] < 160 ? 1 : 0;
  // connected components (8-neighbourhood), union–find
  const parent = new Int32Array(W * H).map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const unite = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (!ink[i]) continue;
    if (x > 0 && ink[i - 1]) unite(i, i - 1);
    if (y > 0) {
      if (ink[i - W]) unite(i, i - W);
      if (x > 0 && ink[i - W - 1]) unite(i, i - W - 1);
      if (x < W - 1 && ink[i - W + 1]) unite(i, i - W + 1);
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < W * H; i++) if (ink[i]) { const r = find(i); let g = groups.get(r); if (!g) groups.set(r, (g = [])); g.push(i); }
  const blobs: Blob[] = [];
  for (const pixels of groups.values()) {
    if (pixels.length < 4) continue;
    const step = Math.max(1, Math.floor(pixels.length / 80));
    const points: [number, number][] = [];
    for (let j = 0; j < pixels.length; j += step) points.push([pixels[j] % W, Math.floor(pixels[j] / W)]);
    blobs.push({ points, weight: pixels.length, pixels });
  }
  if (blobs.length < k) return null;
  const lines = splitLines(blobs, k, expected);
  if (lines.length !== k) return null;
  const out: ArrayBuffer[] = [];
  for (const line of lines) {
    let x0 = W, y0 = H, x1 = 0, y1 = 0;
    for (const b of line) for (const i of b.pixels) { const x = i % W, y = (i / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const pad = 8, w = x1 - x0 + 1 + 2 * pad, h = y1 - y0 + 1 + 2 * pad;
    const lc = new OffscreenCanvas(w, h);
    const l = lc.getContext('2d')!;
    const img = l.createImageData(w, h);
    img.data.fill(255);
    for (const b of line) for (const i of b.pixels) {
      const x = i % W - x0 + pad, y = ((i / W) | 0) - y0 + pad, o = (y * w + x) * 4;
      img.data[o] = px[i * 4]; img.data[o + 1] = px[i * 4 + 1]; img.data[o + 2] = px[i * 4 + 2];
    }
    l.putImageData(img, 0, 0);
    out.push(await (await lc.convertToBlob({ type: 'image/png' })).arrayBuffer());
  }
  return out;
}
