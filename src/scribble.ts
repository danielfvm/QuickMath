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

