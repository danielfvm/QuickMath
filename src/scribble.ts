// Scribble-to-erase: recognising a crossing-out zigzag.
type Point = [number, number, number];

/**
 * Is this pen stroke a scribble (a zigzag drawn to cross something out)? Returns the zigzag's
 * spacing in world units, or 0. Many back-and-forth reversals along one axis, and far more ink
 * than its outline: handwriting has at most a few reversals per stroke.
 */
export function scribbleSpacing(points: Point[]): number {
  if (points.length < 12) return 0;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, len = 0;
  for (let i = 0; i < points.length; i++) {
    const [x, y] = points[i];
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
    if (i) len += Math.hypot(x - points[i - 1][0], y - points[i - 1][1]);
  }
  const w = x1 - x0, h = y1 - y0;
  if (Math.max(w, h) < 20) return 0;
  const reversals = (axis: 0 | 1, extent: number) => {
    const eps = Math.max(4, extent * 0.25);
    let dir = 0, n = 0, anchor = points[0][axis];
    for (const p of points) {
      const d = p[axis] - anchor;
      if (Math.abs(d) < eps) continue;
      const nd = Math.sign(d);
      if (dir && nd !== dir) n++;
      dir = nd; anchor = p[axis];
    }
    // count turning points only: keep the extreme as anchor
    return n;
  };
  const ry = reversals(1, h), rx = reversals(0, w);
  const r = Math.max(rx, ry);
  if (r < 4 || len < 2.5 * (w + h)) return 0;
  // spacing between zigzag lines, across the direction of travel
  const across = ry >= rx ? w : h;
  return Math.max(across / (r / 2 + 1), 6);
}


// Circle-to-select: recognising a loop drawn around something.

/**
 * Is this stroke a closed loop (a lasso)? It must go around its own centre (most of a full turn)
 * and end near where it started, or cross back over its beginning.
 */
export function isLoop(points: Point[]): boolean {
  if (points.length < 10) return false;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of points) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const w = x1 - x0, h = y1 - y0, diag = Math.hypot(w, h);
  if (Math.min(w, h) < 20 || Math.min(w, h) < diag * 0.15) return false; // too small, or a line
  // the angle swept around the centre: a loop turns about a full circle
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  let swept = 0, prev = Math.atan2(points[0][1] - cy, points[0][0] - cx);
  for (const [x, y] of points) {
    const a = Math.atan2(y - cy, x - cx);
    let d = a - prev;
    if (d > Math.PI) d -= 2 * Math.PI; else if (d < -Math.PI) d += 2 * Math.PI;
    swept += d; prev = a;
  }
  if (Math.abs(swept) < 1.7 * Math.PI) return false;
  // closed: the end comes back to the first part of the stroke
  const [ex, ey] = points[points.length - 1];
  const head = points.slice(0, Math.max(2, Math.floor(points.length * 0.25)));
  return head.some(([x, y]) => Math.hypot(x - ex, y - ey) < diag * 0.2);
}

/** Is (x, y) inside the polygon? (even–odd rule) */
export function insidePolygon(x: number, y: number, poly: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
