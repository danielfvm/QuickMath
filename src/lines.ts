// Split handwriting into lines (stroke groups), for readers that read one formula per image.
// The number of lines comes from a first read of the whole selection, so a fraction bar or
// integral limits are never mistaken for a line break: only k − 1 cuts are made.

export interface Ink { points: [number, number, ...unknown[]][]; weight?: number }

const center = (s: Ink) => s.points.reduce((a, p) => a + p[1], 0) / s.points.length;

/** Ink amount of a stroke: path length (point count says more about drawing speed). */
function weight(s: Ink): number {
  if (typeof s.weight === 'number') return s.weight;
  let l = 0;
  for (let i = 1; i < s.points.length; i++) l += Math.hypot(s.points[i][0] - s.points[i - 1][0], s.points[i][1] - s.points[i - 1][1]);
  return Math.max(l, 1);
}

/** Visible symbols in a LaTeX row: a rough measure of how much ink it takes. */
export function glyphCount(tex: string): number {
  const t = tex.replace(/\\(frac|dfrac|tfrac|left|right|mathrm|operatorname|text|begin\{[^}]*\}|end\{[^}]*\})/g, '')
    .replace(/\\(sqrt|int|sum|prod|lim|infty|cdot|times|pm|le|ge|neq|alpha|beta|gamma|delta|theta|pi|sigma|lambda|mu|partial|[a-zA-Z]+)/g, 'G')
    .replace(/[{}\s&^_]/g, '');
  return Math.max(1, t.length);
}

/**
 * Split strokes into k lines, top to bottom. Cuts are horizontal and chosen together so that
 * (1) they cross little ink and (2) each line's share of the ink matches `expected` (its share
 * of the symbols, from a first read). Strokes go to the line holding their vertical centre.
 */
export function splitLines<T extends Ink>(strokes: T[], k: number, expected?: number[]): T[][] {
  if (k <= 1 || strokes.length < k) return [strokes];
  const W = strokes.map(weight), total = W.reduce((a, b) => a + b, 0);
  const C = strokes.map(center);
  const allY = strokes.flatMap((s) => s.points.map((p) => p[1]));
  const lo = Math.min(...allY), hi = Math.max(...allY);
  const N = 160;
  const Y = Array.from({ length: N + 1 }, (_, i) => lo - 1 + ((hi - lo + 2) * i) / N); // Y[0] < all, Y[N] > all
  const exp = expected && expected.length === k ? expected.map((e) => e / expected.reduce((a, b) => a + b, 0)) : null;
  // cost of the line made of strokes with centre in (Y[a], Y[b]]: ink of those strokes outside the band
  const memo = new Map<number, { cost: number; share: number; n: number }>();
  const band = (a: number, b: number) => {
    const key = a * (N + 1) + b;
    let r = memo.get(key);
    if (!r) {
      let cost = 0, w = 0, n = 0;
      strokes.forEach((s, i) => {
        if (C[i] <= Y[a] || C[i] > Y[b]) return;
        n++; w += W[i];
        let out = 0;
        for (const p of s.points) if (p[1] <= Y[a] || p[1] > Y[b]) out++;
        cost += W[i] * out / s.points.length;
      });
      r = { cost: cost / total, share: w / total, n };
      memo.set(key, r);
    }
    return r;
  };
  // DP over cut positions: best[j][b] = min cost of j lines covering (Y[0], Y[b]]
  const INF = 1e9;
  const best = Array.from({ length: k + 1 }, () => new Array<number>(N + 1).fill(INF));
  const from = Array.from({ length: k + 1 }, () => new Array<number>(N + 1).fill(-1));
  best[0][0] = 0;
  for (let j = 1; j <= k; j++) {
    for (let b = 1; b <= N; b++) {
      for (let a = 0; a < b; a++) {
        if (best[j - 1][a] >= INF) continue;
        const r = band(a, b);
        if (!r.n) continue;
        const dev = exp ? Math.abs(r.share - exp[j - 1]) : 0;
        const v = best[j - 1][a] + r.cost + 0.5 * dev;
        if (v < best[j][b]) { best[j][b] = v; from[j][b] = a; }
      }
    }
  }
  if (best[k][N] >= INF) return [strokes];
  const cuts: number[] = [];
  for (let j = k, b = N; j > 0; j--) { cuts.unshift(b); b = from[j][b]; }
  const lines: T[][] = cuts.map(() => []);
  strokes.forEach((s, i) => { const li = cuts.findIndex((b) => C[i] <= Y[b]); lines[li < 0 ? k - 1 : li].push(s); });
  // a long descender (the tail of a y, an integral) belongs to the line whose ink it touches
  const near = (s: Ink, line: Ink[]) => {
    let d = Infinity;
    for (const o of line) {
      if (o === s) continue;
      for (const p of s.points) for (const q of o.points) { const e = Math.hypot(p[0] - q[0], p[1] - q[1]); if (e < d) d = e; }
    }
    return d;
  };
  for (let li = 0; li < lines.length; li++) {
    for (const s of [...lines[li]]) {
      if (lines[li].length < 2) continue;
      const own = near(s, lines[li]);
      let bestLi = li, bestD = own;
      lines.forEach((l, lj) => { if (lj !== li) { const d = near(s, l); if (d < bestD * 0.5) { bestD = d; bestLi = lj; } } });
      if (bestLi !== li) { lines[li].splice(lines[li].indexOf(s), 1); lines[bestLi].push(s); }
    }
  }
  return lines.filter((l) => l.length);
}

/** Rows of a whole-selection read: "a \\ b", or a matrix/array/aligned block. */
export function readRows(tex: string): string[] {
  // the whole read is one block (possibly in brackets): its rows are the lines
  const m = /^\s*(?:\\left)?[([{|.]?\s*\\begin\{([pbBvV]?matrix|array|aligned|gathered|align\*?|gather\*?|cases|split)\}(?:\{[^}]*\})?([\s\S]*?)\\end\{\1\}\s*(?:\\right)?[)\]}|.]?\s*$/.exec(tex);
  const body = m ? m[2] : tex;
  // split at top-level \\ only (not inside cases, matrices…)
  const rows: string[] = [];
  let depth = 0, cur = '';
  for (let i = 0; i < body.length; i++) {
    if (body.startsWith('\\begin{', i)) depth++;
    else if (body.startsWith('\\end{', i)) depth--;
    if (depth === 0 && body.startsWith('\\\\', i)) { rows.push(cur); cur = ''; i++; continue; }
    cur += body[i];
  }
  rows.push(cur);
  const out = rows.map((r) => (m ? r.replace(/&/g, '') : r).trim()).filter(Boolean);
  // separate lines of work have relations; a real matrix or a piecewise function does not split
  if (out.length > 1 && !out.every((r) => /=|<|>|\\(le|ge|leq|geq|approx|neq)\b|\?/.test(r))) return [tex];
  return out.length ? out : [tex];
}
