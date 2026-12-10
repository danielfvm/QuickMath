// Infinite canvas: camera, vector strokes in world coordinates, tools, selection, history.
import { getStroke } from 'perfect-freehand';
import { insidePolygon, isLoop, scribbleSpacing } from './scribble';

export type Tool = 'select' | 'pen' | 'highlighter' | 'eraser' | 'pan';
export type Point = [number, number, number]; // x, y, pressure
export interface Rect { x: number; y: number; w: number; h: number }

export interface Stroke {
  id: string;
  kind: 'pen' | 'highlighter';
  color: string; // 'ink' resolves to the theme's ink color
  size: number;  // world units
  points: Point[];
  pressure: boolean; // real pen pressure available
}

interface CachedStroke { path: Path2D; bbox: Rect }

export type Op =
  | { t: 'add'; strokes: Stroke[] }
  | { t: 'remove'; strokes: Stroke[] }
  | { t: 'move'; ids: string[]; dx: number; dy: number };

export interface BoardEvents {
  onSelectionChange?(sel: Rect | null, screen: Rect | null): void;
  onViewChange?(): void;
  onHistoryChange?(canUndo: boolean, canRedo: boolean): void;
  /** A change made here (drawing, erasing, moving, undo/redo), in the form to replay elsewhere. */
  onOp?(op: Op): void;
  /** The stroke being drawn right now (null when it ends). */
  onLive?(s: Stroke | null): void;
  /** Pointer position in world coordinates (null when it leaves the canvas). */
  onPointer?(p: { x: number; y: number } | null): void;
}

/** The op that undoes `op`. */
export function invert(op: Op): Op {
  if (op.t === 'add') return { t: 'remove', strokes: op.strokes };
  if (op.t === 'remove') return { t: 'add', strokes: op.strokes };
  return { t: 'move', ids: op.ids, dx: -op.dx, dy: -op.dy };
}

export const STORAGE_KEY = 'quickmath.board.v1';
const GRID = 32;

const uid = () => Math.random().toString(36).slice(2, 10);

function outlineToPath(outline: number[][]): Path2D {
  if (outline.length < 2) return new Path2D();
  let d = `M${outline[0][0]},${outline[0][1]}`;
  for (let i = 1; i < outline.length; i++) {
    const [x0, y0] = outline[i];
    const [x1, y1] = outline[(i + 1) % outline.length];
    d += ` Q${x0},${y0} ${(x0 + x1) / 2},${(y0 + y1) / 2}`;
  }
  return new Path2D(d + ' Z');
}

function strokeOutline(s: Stroke, last = true): number[][] {
  const hl = s.kind === 'highlighter';
  return getStroke(s.points, {
    size: s.size,
    thinning: hl ? 0 : s.pressure ? 0.6 : 0.5,
    smoothing: 0.5,
    streamline: hl ? 0.6 : 0.45,
    simulatePressure: !hl && !s.pressure,
    last,
    start: { cap: true },
    end: { cap: true },
  });
}

function bboxOf(points: Point[], pad: number): Rect {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of points) {
    if (x < x0) x0 = x; if (y < y0) y0 = y;
    if (x > x1) x1 = x; if (y > y1) y1 = y;
  }
  return { x: x0 - pad, y: y0 - pad, w: x1 - x0 + 2 * pad, h: y1 - y0 + 2 * pad };
}

export function unionRect(rs: Rect[]): Rect | null {
  if (!rs.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rs) {
    x0 = Math.min(x0, r.x); y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w); y1 = Math.max(y1, r.y + r.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

const intersects = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export class Board {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  strokes: Stroke[] = [];
  private cache = new Map<string, CachedStroke>();
  cam = { x: 0, y: 0, zoom: 1 };
  tool: Tool = 'pen';
  penColor = 'ink';
  penSize = 3;
  hlColor = '#ffd43b';
  hlSize = 22;
  eraserSize = 14; // screen px radius
  scribbleErase = true; // scribbling over strokes erases them
  lassoSelect = false;  // a pen loop drawn around strokes selects them

  selection = new Set<string>();
  private selRect: Rect | null = null;       // rubber band, world coords
  private flash: { rect: Rect; until: number } | null = null;

  private undoStack: Op[] = [];
  private redoStack: Op[] = [];

  private pointers = new Map<number, { x: number; y: number; type: string }>();
  private gesture: null | {
    kind: 'draw' | 'erase' | 'pan' | 'band' | 'move' | 'pinch' | 'zoom';
    stroke?: Stroke;
    erased?: Stroke[];
    start?: { x: number; y: number };
    last?: { x: number; y: number };
    moved?: { dx: number; dy: number };
    pinch?: { dist: number; cx: number; cy: number; zoom: number; camx: number; camy: number };
    zoom?: { x: number; y: number; zoom: number };
  } = null;
  private spaceDown = false;
  private hover: { x: number; y: number } | null = null;
  private dirty = true;
  private dpr = 1;
  private saveTimer = 0;
  private storageKey = STORAGE_KEY;
  /** Strokes other people are drawing right now, by person. */
  private remoteLive = new Map<string, Stroke>();

  constructor(canvas: HTMLCanvasElement, private ev: BoardEvents = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.load();
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    this.bind();
    const loop = () => { if (this.dirty || this.flash) this.draw(); requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.invalidate());
    // a pending debounced save must not be lost when the page goes away
    const flush = () => { if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = 0; this.save(); } };
    addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
  }

  // ------------------------------------------------------------ coordinates
  toWorld(sx: number, sy: number) { return { x: sx / this.cam.zoom + this.cam.x, y: sy / this.cam.zoom + this.cam.y }; }
  toScreen(wx: number, wy: number) { return { x: (wx - this.cam.x) * this.cam.zoom, y: (wy - this.cam.y) * this.cam.zoom }; }
  rectToScreen(r: Rect): Rect {
    const p = this.toScreen(r.x, r.y);
    return { x: p.x, y: p.y, w: r.w * this.cam.zoom, h: r.h * this.cam.zoom };
  }

  invalidate() { this.dirty = true; }

  private resize() {
    this.dpr = window.devicePixelRatio || 1;
    const { clientWidth: w, clientHeight: h } = this.canvas;
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.invalidate();
    this.emitSelection();
  }

  // ------------------------------------------------------------ tools
  setTool(t: Tool) {
    this.tool = t;
    if (t !== 'select') this.clearSelection();
    this.canvas.dataset.tool = t;
    this.invalidate();
  }

  // ------------------------------------------------------------ stroke cache
  private cached(s: Stroke): CachedStroke {
    let c = this.cache.get(s.id);
    if (!c) {
      c = { path: outlineToPath(strokeOutline(s)), bbox: bboxOf(s.points, s.size) };
      this.cache.set(s.id, c);
    }
    return c;
  }

  bboxOfStroke(s: Stroke) { return this.cached(s).bbox; }

  // ------------------------------------------------------------ history
  private apply(op: Op, inverse = false) {
    const add = (ss: Stroke[]) => {
      const have = new Set(this.strokes.map((s) => s.id));
      this.strokes.push(...ss.filter((s) => !have.has(s.id)));
    };
    const remove = (ss: Stroke[]) => {
      const ids = new Set(ss.map((s) => s.id));
      this.strokes = this.strokes.filter((s) => !ids.has(s.id));
      ids.forEach((id) => { this.cache.delete(id); this.selection.delete(id); });
    };
    if (op.t === 'add') (inverse ? remove : add)(op.strokes);
    else if (op.t === 'remove') (inverse ? add : remove)(op.strokes);
    else {
      const k = inverse ? -1 : 1;
      const ids = new Set(op.ids);
      for (const s of this.strokes) if (ids.has(s.id)) {
        for (const p of s.points) { p[0] += k * op.dx; p[1] += k * op.dy; }
        this.cache.delete(s.id);
      }
    }
  }

  private commit(op: Op, alreadyApplied = false) {
    if (!alreadyApplied) this.apply(op);
    this.undoStack.push(op);
    if (this.undoStack.length > 500) this.undoStack.shift();
    this.redoStack = [];
    this.changed();
    this.ev.onOp?.(op);
  }

  undo() {
    const op = this.undoStack.pop(); if (!op) return;
    this.apply(op, true); this.redoStack.push(op); this.changed();
    this.ev.onOp?.(invert(op));
  }
  redo() {
    const op = this.redoStack.pop(); if (!op) return;
    this.apply(op); this.undoStack.push(op); this.changed();
    this.ev.onOp?.(op);
  }

  // ------------------------------------------------------------ shared boards
  /** Apply someone else's change: shown and saved, but not part of this user's undo history. */
  applyRemote(op: Op) {
    // their copies of the strokes: never share objects with the sender's message
    this.apply(JSON.parse(JSON.stringify(op)) as Op);
    this.changed();
  }
  /** Replace the whole board (joining a shared board). Clears undo history. */
  replaceAll(strokes: Stroke[]) {
    this.strokes = JSON.parse(JSON.stringify(strokes));
    this.cache.clear(); this.selection.clear(); this.remoteLive.clear();
    this.undoStack = []; this.redoStack = [];
    this.changed();
  }
  /** Switch where the board is saved; with `load`, show what is stored there. */
  useStorage(key: string, load: boolean) {
    clearTimeout(this.saveTimer);
    if (this.gesture?.kind === 'draw') this.gesture = null;
    this.save(); // finish saving the board being left
    this.storageKey = key;
    if (load) {
      this.strokes = []; this.cache.clear(); this.selection.clear(); this.remoteLive.clear();
      this.undoStack = []; this.redoStack = [];
      this.load();
      this.changed();
    }
  }
  setRemoteLive(who: string, s: Stroke | null) {
    if (s) this.remoteLive.set(who, s); else this.remoteLive.delete(who);
    this.invalidate();
  }
  worldToScreen(x: number, y: number) { return { x: (x - this.cam.x) * this.cam.zoom, y: (y - this.cam.y) * this.cam.zoom }; }

  private changed() {
    this.invalidate();
    this.emitSelection();
    this.ev.onHistoryChange?.(this.undoStack.length > 0, this.redoStack.length > 0);
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.save(), 400);
  }

  // ------------------------------------------------------------ persistence
  private save() {
    try {
      const data = {
        cam: this.cam,
        strokes: this.strokes.map((s) => ({ ...s, points: s.points.map(([x, y, p]) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10, Math.round(p * 100) / 100]) })),
      };
      localStorage.setItem(this.storageKey, JSON.stringify(data));
    } catch { /* storage full: keep working in memory */ }
  }
  private load() {
    try {
      const d = JSON.parse(localStorage.getItem(this.storageKey) ?? 'null');
      if (d?.strokes) this.strokes = d.strokes;
      if (d?.cam) this.cam = d.cam;
    } catch { /* ignore corrupt state */ }
  }
  saveView() { clearTimeout(this.saveTimer); this.saveTimer = window.setTimeout(() => this.save(), 400); }

  clearAll() {
    if (!this.strokes.length) return;
    this.commit({ t: 'remove', strokes: [...this.strokes] });
  }

  // ------------------------------------------------------------ selection
  clearSelection() { if (this.selection.size) { this.selection.clear(); this.emitSelection(); this.invalidate(); } }
  selectAll() { this.setTool('select'); this.selection = new Set(this.strokes.map((s) => s.id)); this.emitSelection(); this.invalidate(); }

  selectedStrokes() { return this.strokes.filter((s) => this.selection.has(s.id)); }

  selectionBounds(): Rect | null {
    return unionRect(this.selectedStrokes().map((s) => this.cached(s).bbox));
  }

  private emitSelection() {
    const r = this.selectionBounds();
    this.ev.onSelectionChange?.(r, r ? this.rectToScreen(r) : null);
  }

  /** Paste copies of strokes centred on the pointer (or the middle of the view), as one undo step,
   *  and select them. Pasting again at the same spot shifts each copy a little. */
  pasteStrokes(src: Stroke[]): Stroke[] {
    if (!src.length) return [];
    const box = unionRect(src.map((s) => this.cached(s).bbox))!;
    const sp = this.hover ?? { x: this.canvas.clientWidth / 2, y: this.canvas.clientHeight / 2 };
    const at = this.toWorld(sp.x, sp.y);
    const same = this.lastPaste && Math.hypot(this.lastPaste.x - at.x, this.lastPaste.y - at.y) < 1;
    this.pasteCount = same ? this.pasteCount + 1 : 0;
    this.lastPaste = at;
    const shift = (this.pasteCount * 24) / this.cam.zoom;
    const dx = at.x - (box.x + box.w / 2) + shift, dy = at.y - (box.y + box.h / 2) + shift;
    const copies: Stroke[] = src.map((s) => ({ ...s, id: uid(), points: s.points.map((p) => [p[0] + dx, p[1] + dy, p[2]] as Point) }));
    this.commit({ t: 'add', strokes: copies });
    this.setTool('select');
    this.selection = new Set(copies.map((s) => s.id));
    this.emitSelection();
    this.invalidate();
    return copies;
  }
  private lastPaste: { x: number; y: number } | null = null;
  private pasteCount = 0;

  deleteSelection() {
    const ss = this.selectedStrokes();
    if (!ss.length) return;
    this.commit({ t: 'remove', strokes: ss });
  }

  private selectInRect(r: Rect) {
    this.selection.clear();
    for (const s of this.strokes) {
      if (!intersects(this.cached(s).bbox, r)) continue;
      if (s.points.some(([x, y]) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h)) this.selection.add(s.id);
    }
  }

  // ------------------------------------------------------------ camera
  zoomAt(sx: number, sy: number, factor: number) {
    const z = Math.min(8, Math.max(0.1, this.cam.zoom * factor));
    const w = this.toWorld(sx, sy);
    this.cam.zoom = z;
    this.cam.x = w.x - sx / z;
    this.cam.y = w.y - sy / z;
    this.viewChanged();
  }
  panBy(dxScreen: number, dyScreen: number) {
    this.cam.x -= dxScreen / this.cam.zoom;
    this.cam.y -= dyScreen / this.cam.zoom;
    this.viewChanged();
  }
  private viewChanged() { this.invalidate(); this.emitSelection(); this.ev.onViewChange?.(); this.saveView(); }

  resetZoom() { const c = { x: this.canvas.clientWidth / 2, y: this.canvas.clientHeight / 2 }; this.zoomAt(c.x, c.y, 1 / this.cam.zoom); }

  /** Animate the camera so `r` is centered and visible, then flash it. */
  focus(r: Rect, flash = true) {
    const W = this.canvas.clientWidth, H = this.canvas.clientHeight;
    const z = Math.min(2, Math.max(0.25, Math.min((W * 0.6) / r.w, (H * 0.6) / r.h)));
    const target = { zoom: z, x: r.x + r.w / 2 - W / 2 / z, y: r.y + r.h / 2 - H / 2 / z };
    const from = { ...this.cam };
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 350);
      const e = 1 - Math.pow(1 - k, 3);
      this.cam = { zoom: from.zoom + (target.zoom - from.zoom) * e, x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e };
      this.viewChanged();
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    if (flash) this.flash = { rect: r, until: performance.now() + 1600 };
  }

  // ------------------------------------------------------------ input
  private bind() {
    const c = this.canvas;
    c.addEventListener('pointerdown', (e) => this.onDown(e));
    c.addEventListener('pointermove', (e) => this.onMove(e));
    c.addEventListener('pointerup', (e) => this.onUp(e));
    c.addEventListener('pointercancel', (e) => this.onUp(e));
    c.addEventListener('pointerleave', () => { this.hover = null; this.ev.onPointer?.(null); this.invalidate(); });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) this.zoomAt(e.offsetX, e.offsetY, Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0025)));
      else this.panBy(-e.deltaX, -e.deltaY);
    }, { passive: false });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space' && !isTyping(e)) { if (!this.spaceDown) { this.spaceDown = true; c.dataset.pan = '1'; } e.preventDefault(); }
    });
    window.addEventListener('keyup', (e) => { if (e.code === 'Space') { this.spaceDown = false; delete c.dataset.pan; } });
    // zoom cursor while Ctrl (⌘) is held
    const zoomKey = (e: KeyboardEvent) => { if (e.ctrlKey || e.metaKey) c.dataset.zoom = '1'; else delete c.dataset.zoom; };
    window.addEventListener('keydown', zoomKey);
    window.addEventListener('keyup', zoomKey);
    window.addEventListener('blur', () => delete c.dataset.zoom);
  }

  private onDown(e: PointerEvent) {
    const c = this.canvas;
    c.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY, type: e.pointerType });

    // two touch fingers → pinch/pan, cancel any stroke in progress
    const touches = [...this.pointers.values()].filter((p) => p.type === 'touch');
    if (touches.length === 2) {
      if (this.gesture?.kind === 'draw') this.gesture = null;
      const [a, b] = touches;
      this.gesture = { kind: 'pinch', pinch: { dist: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, zoom: this.cam.zoom, camx: this.cam.x, camy: this.cam.y } };
      this.invalidate();
      return;
    }
    if (this.gesture) return;

    const sp = { x: e.offsetX, y: e.offsetY };
    const wp = this.toWorld(sp.x, sp.y);
    // Ctrl (⌘) + drag zooms around the point pressed: up or right zooms in. Handy with a pen tablet.
    if ((e.ctrlKey || e.metaKey) && e.button === 0) {
      this.gesture = { kind: 'zoom', start: sp, zoom: { x: sp.x, y: sp.y, zoom: this.cam.zoom } };
      return;
    }
    if (e.button === 1 || this.spaceDown || this.tool === 'pan' || (e.button === 2)) {
      this.gesture = { kind: 'pan', last: sp };
      return;
    }
    const tool = e.pointerType === 'pen' && e.button === 5 ? 'eraser' : this.tool; // pen eraser end
    if (tool === 'pen' || tool === 'highlighter') {
      this.clearSelection(); // e.g. after circling something with the pen
      const hl = tool === 'highlighter';
      const pressure = e.pointerType === 'pen' && e.pressure > 0 && e.pressure !== 0.5;
      const s: Stroke = {
        id: uid(), kind: hl ? 'highlighter' : 'pen', color: hl ? this.hlColor : this.penColor,
        size: (hl ? this.hlSize : this.penSize) / Math.sqrt(this.cam.zoom), points: [[wp.x, wp.y, e.pressure || 0.5]], pressure,
      };
      this.gesture = { kind: 'draw', stroke: s };
    } else if (tool === 'eraser') {
      this.gesture = { kind: 'erase', erased: [] };
      this.eraseAt(sp.x, sp.y);
    } else if (tool === 'select') {
      const b = this.selectionBounds();
      if (b && wp.x >= b.x && wp.x <= b.x + b.w && wp.y >= b.y && wp.y <= b.y + b.h) {
        this.gesture = { kind: 'move', start: wp, last: wp, moved: { dx: 0, dy: 0 } };
      } else {
        this.gesture = { kind: 'band', start: wp };
        this.selRect = { x: wp.x, y: wp.y, w: 0, h: 0 };
        this.selection.clear();
        this.emitSelection();
      }
    }
    this.invalidate();
  }

  private onMove(e: PointerEvent) {
    const sp = { x: e.offsetX, y: e.offsetY };
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x: sp.x, y: sp.y, type: e.pointerType });
    this.hover = sp;
    if (this.ev.onPointer) { const w = this.toWorld(sp.x, sp.y); this.ev.onPointer(w); }
    const g = this.gesture;
    if (!g) { if (this.tool === 'eraser') this.invalidate(); return; }

    if (g.kind === 'pinch' && g.pinch) {
      const t = [...this.pointers.values()].filter((p) => p.type === 'touch');
      if (t.length < 2) return;
      const [a, b] = t;
      const dist = Math.hypot(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      const p = g.pinch;
      const z = Math.min(8, Math.max(0.1, p.zoom * dist / p.dist));
      const anchor = { x: p.cx / p.zoom + p.camx, y: p.cy / p.zoom + p.camy };
      this.cam = { zoom: z, x: anchor.x - cx / z, y: anchor.y - cy / z };
      this.viewChanged();
      return;
    }
    if (g.kind === 'zoom' && g.zoom && g.start) {
      const d = (g.start.y - sp.y) + (sp.x - g.start.x);
      this.zoomAt(g.zoom.x, g.zoom.y, (g.zoom.zoom * Math.exp(d * 0.008)) / this.cam.zoom);
      return;
    }
    if (g.kind === 'pan' && g.last) { this.panBy(sp.x - g.last.x, sp.y - g.last.y); g.last = sp; return; }

    const events = e.getCoalescedEvents?.() ?? [e];
    if (g.kind === 'draw' && g.stroke) {
      for (const ce of events) {
        const w = this.toWorld(ce.offsetX, ce.offsetY);
        g.stroke.points.push([w.x, w.y, ce.pressure || 0.5]);
      }
      this.ev.onLive?.(g.stroke);
    } else if (g.kind === 'erase') {
      for (const ce of events) this.eraseAt(ce.offsetX, ce.offsetY);
    } else if (g.kind === 'band' && g.start) {
      const w = this.toWorld(sp.x, sp.y);
      this.selRect = { x: Math.min(g.start.x, w.x), y: Math.min(g.start.y, w.y), w: Math.abs(w.x - g.start.x), h: Math.abs(w.y - g.start.y) };
      this.selectInRect(this.selRect);
      this.emitSelection();
    } else if (g.kind === 'move' && g.last && g.moved) {
      const w = this.toWorld(sp.x, sp.y);
      const dx = w.x - g.last.x, dy = w.y - g.last.y;
      this.apply({ t: 'move', ids: [...this.selection], dx, dy });
      g.moved.dx += dx; g.moved.dy += dy;
      g.last = w;
      this.emitSelection();
    }
    this.invalidate();
  }

  private onUp(e: PointerEvent) {
    this.pointers.delete(e.pointerId);
    const g = this.gesture;
    if (!g) return;
    if (g.kind === 'pinch') { if (this.pointers.size === 0) this.gesture = null; return; }
    this.gesture = null;
    if (g.kind === 'draw' && g.stroke) {
      const s = g.stroke;
      if (s.points.length === 1) s.points.push([s.points[0][0] + 0.1, s.points[0][1] + 0.1, s.points[0][2]]); // dot
      this.ev.onLive?.(null);
      const circled = s.kind === 'pen' && this.lassoSelect ? this.circled(s) : [];
      if (circled.length) {
        // the loop itself isn't kept: it selects what it goes around (the pen stays the tool)
        this.selection = new Set(circled.map((c) => c.id));
        this.emitSelection();
        this.invalidate();
        return;
      }
      const crossed = s.kind === 'pen' && this.scribbleErase ? this.scribbledOver(s) : [];
      if (crossed.length) {
        this.commit({ t: 'remove', strokes: crossed });
        this.flashRect(unionRect(crossed.map((c) => this.cached(c).bbox)));
      } else this.commit({ t: 'add', strokes: [s] });
    } else if (g.kind === 'erase' && g.erased?.length) {
      this.commit({ t: 'remove', strokes: g.erased }, true);
    } else if (g.kind === 'band') {
      this.selRect = null;
      this.emitSelection();
    } else if (g.kind === 'move' && g.moved && (g.moved.dx || g.moved.dy)) {
      this.commit({ t: 'move', ids: [...this.selection], dx: g.moved.dx, dy: g.moved.dy }, true);
    }
    this.invalidate();
  }

  /** Strokes a loop goes around: nearly all of their ink lies inside it. */
  private circled(loop: Stroke): Stroke[] {
    if (!isLoop(loop.points)) return [];
    const lb = this.cached(loop).bbox;
    return this.strokes.filter((s) => {
      const b = this.cached(s).bbox;
      if (b.x < lb.x || b.y < lb.y || b.x + b.w > lb.x + lb.w || b.y + b.h > lb.y + lb.h) return false;
      const inside = s.points.filter(([x, y]) => insidePolygon(x, y, loop.points)).length;
      return inside >= s.points.length * 0.9;
    });
  }

  /** Strokes a scribble crosses out: most of their ink lies within the zigzag. */
  private scribbledOver(sc: Stroke): Stroke[] {
    const spacing = scribbleSpacing(sc.points);
    if (!spacing) return [];
    const r = Math.max(spacing * 0.75, sc.size * 2);
    const sb = this.cached(sc).bbox;
    // only ink within the scribble's outline (plus a small margin) counts: a loose zigzag's wide
    // radius must not reach the neighbouring symbols
    const m = Math.max(sc.size * 2, r * 0.1);
    const pad = { x: sb.x - m, y: sb.y - m, w: sb.w + 2 * m, h: sb.h + 2 * m };
    const pts = sc.points;
    const hit: Stroke[] = [];
    for (const s of this.strokes) {
      const c = this.cached(s);
      if (!intersects(c.bbox, pad)) continue;
      let inside = 0;
      for (const [x, y] of s.points) {
        if (x < pad.x || x > pad.x + pad.w || y < pad.y || y > pad.y + pad.h) continue;
        for (let i = 0; i < pts.length - 1; i++) {
          if (distToSegment(x, y, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <= r) { inside++; break; }
        }
      }
      if (inside >= s.points.length * 0.7) hit.push(s);
    }
    return hit;
  }

  private flashRect(r: Rect | null) {
    if (r) { this.flash = { rect: r, until: performance.now() + 500 }; this.invalidate(); }
  }

  private eraseAt(sx: number, sy: number) {
    const w = this.toWorld(sx, sy);
    const r = this.eraserSize / this.cam.zoom;
    const hitBox = { x: w.x - r, y: w.y - r, w: 2 * r, h: 2 * r };
    const hits: Stroke[] = [];
    for (const s of this.strokes) {
      const c = this.cached(s);
      if (!intersects(c.bbox, hitBox)) continue;
      const pts = s.points;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[Math.min(i + 1, pts.length - 1)];
        if (distToSegment(w.x, w.y, a[0], a[1], b[0], b[1]) <= r + s.size / 2) { hits.push(s); break; }
      }
    }
    if (hits.length) {
      this.apply({ t: 'remove', strokes: hits });
      this.gesture?.erased?.push(...hits);
      this.invalidate();
    }
  }

  // ------------------------------------------------------------ drawing
  private theme() {
    const cs = getComputedStyle(document.documentElement);
    return {
      bg: cs.getPropertyValue('--canvas-bg').trim() || '#fbfaf7',
      grid: cs.getPropertyValue('--canvas-grid').trim() || '#e4e1da',
      ink: cs.getPropertyValue('--ink').trim() || '#1d1d1f',
      accent: cs.getPropertyValue('--accent').trim() || '#4c6ef5',
    };
  }

  private draw() {
    this.dirty = false;
    const { ctx, cam, dpr } = this;
    const W = this.canvas.width, H = this.canvas.height;
    const th = this.theme();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = th.bg;
    ctx.fillRect(0, 0, W, H);

    // grid: dots, with spacing that adapts to zoom
    let step = GRID;
    while (step * cam.zoom < 18) step *= 2;
    while (step * cam.zoom > 72) step /= 2;
    const r = Math.max(0.9, Math.min(1.6, cam.zoom)) * dpr;
    ctx.fillStyle = th.grid;
    const x0 = Math.floor(cam.x / step) * step, y0 = Math.floor(cam.y / step) * step;
    const vw = W / dpr / cam.zoom, vh = H / dpr / cam.zoom;
    for (let x = x0; x < cam.x + vw + step; x += step) {
      for (let y = y0; y < cam.y + vh + step; y += step) {
        const sx = (x - cam.x) * cam.zoom * dpr, sy = (y - cam.y) * cam.zoom * dpr;
        ctx.fillRect(sx - r / 2, sy - r / 2, r, r);
      }
    }

    // strokes
    ctx.setTransform(cam.zoom * dpr, 0, 0, cam.zoom * dpr, -cam.x * cam.zoom * dpr, -cam.y * cam.zoom * dpr);
    const view = { x: cam.x, y: cam.y, w: vw, h: vh };
    const live = this.gesture?.kind === 'draw' ? this.gesture.stroke : undefined;
    const drawPass = (kind: Stroke['kind']) => {
      ctx.globalAlpha = kind === 'highlighter' ? 0.38 : 1;
      for (const s of this.strokes) {
        if (s.kind !== kind) continue;
        const c = this.cached(s);
        if (!intersects(c.bbox, view)) continue;
        ctx.fillStyle = s.color === 'ink' ? th.ink : s.color;
        ctx.fill(c.path);
      }
      for (const l of [...this.remoteLive.values(), ...(live ? [live] : [])]) {
        if (l.kind !== kind || l.points.length < 2) continue;
        ctx.fillStyle = l.color === 'ink' ? th.ink : l.color;
        ctx.fill(outlineToPath(strokeOutline(l, false)));
      }
      ctx.globalAlpha = 1;
    };
    drawPass('highlighter');
    drawPass('pen');

    // selection
    const px = 1 / cam.zoom;
    if (this.selection.size) {
      ctx.save();
      ctx.globalAlpha = 0.18;
      ctx.fillStyle = th.accent;
      for (const s of this.selectedStrokes()) { ctx.fill(this.cached(s).path); }
      ctx.restore();
      const b = this.selectionBounds();
      if (b) {
        const p = 8 * px;
        ctx.strokeStyle = th.accent; ctx.lineWidth = 1.5 * px; ctx.setLineDash([6 * px, 4 * px]);
        roundRect(ctx, b.x - p, b.y - p, b.w + 2 * p, b.h + 2 * p, 8 * px); ctx.stroke(); ctx.setLineDash([]);
      }
    }
    if (this.selRect) {
      const s = this.selRect;
      ctx.fillStyle = th.accent; ctx.globalAlpha = 0.08; ctx.fillRect(s.x, s.y, s.w, s.h); ctx.globalAlpha = 1;
      ctx.strokeStyle = th.accent; ctx.lineWidth = 1 * px; ctx.strokeRect(s.x, s.y, s.w, s.h);
    }
    if (this.flash) {
      const left = this.flash.until - performance.now();
      if (left <= 0) this.flash = null;
      else {
        const f = this.flash.rect, p = 12 * px;
        ctx.globalAlpha = Math.min(1, left / 600) * 0.9;
        ctx.strokeStyle = th.accent; ctx.lineWidth = 3 * px;
        roundRect(ctx, f.x - p, f.y - p, f.w + 2 * p, f.h + 2 * p, 10 * px); ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }

    // eraser cursor
    if (this.tool === 'eraser' && this.hover) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.beginPath(); ctx.arc(this.hover.x, this.hover.y, this.eraserSize, 0, Math.PI * 2);
      ctx.strokeStyle = th.ink; ctx.globalAlpha = 0.5; ctx.lineWidth = 1; ctx.stroke(); ctx.globalAlpha = 1;
    }
  }

  // ------------------------------------------------------------ export for the model
  /**
   * Render strokes to a clean image for OCR: white background, black ink,
   * no grid, no highlighter. Longest side ≈ `target` px.
   */
  /**
   * `target`: longest side in px. Or `{ area, minPx }`: size the image to about `area` px²
   * (the resolution a reader model works at) with strokes at least `minPx` wide.
   */
  async exportRegion(strokes: Stroke[], target: number | { area: number; minPx: number } = 448): Promise<{ png: ArrayBuffer; url: string; rect: Rect } | null> {
    const ink = strokes.filter((s) => s.kind === 'pen');
    const rect = unionRect(ink.map((s) => this.cached(s).bbox));
    if (!rect) return null;
    const pad = Math.max(rect.w, rect.h) * 0.08 + 6;
    const R = { x: rect.x - pad, y: rect.y - pad, w: rect.w + 2 * pad, h: rect.h + 2 * pad };
    const scale = typeof target === 'number' ? target / Math.max(R.w, R.h) : Math.min(4, Math.sqrt(target.area / (R.w * R.h)));
    const minPx = typeof target === 'number' ? 2 : target.minPx;
    const cv = document.createElement('canvas');
    cv.width = Math.max(28, Math.round(R.w * scale));
    cv.height = Math.max(28, Math.round(R.h * scale));
    const c = cv.getContext('2d')!;
    c.fillStyle = '#fff'; c.fillRect(0, 0, cv.width, cv.height);
    c.setTransform(scale, 0, 0, scale, -R.x * scale, -R.y * scale);
    c.fillStyle = '#000';
    for (const s of ink) {
      // keep strokes legible when scaling down: enforce a minimum rendered width
      const minW = minPx / scale;
      if (s.size < minW) c.fill(outlineToPath(strokeOutline({ ...s, size: minW })));
      else c.fill(this.cached(s).path);
    }
    const blob: Blob = await new Promise((res) => cv.toBlob((b) => res(b!), 'image/png'));
    return { png: await blob.arrayBuffer(), url: URL.createObjectURL(blob), rect };
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

export function isTyping(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
}
