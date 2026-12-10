// Working together on one board over WebRTC (PeerJS). The person who starts sharing is the
// host: everyone connects to them, they relay changes, and their board is the shared one.
// Drawings travel directly between browsers; the signalling server only introduces them.
import Peer, { type DataConnection, type PeerOptions } from 'peerjs';
import { STORAGE_KEY, type Board, type Op, type Stroke } from './board';

export interface Person { id: string; name: string; color: string; cursor?: { x: number; y: number } | null }
export type CollabState = 'off' | 'connecting' | 'hosting' | 'joined' | 'disconnected';

type Msg =
  | { t: 'hello'; name: string; color: string }
  | { t: 'snapshot'; strokes: Stroke[]; people: Person[] }
  | { t: 'people'; people: Person[] }
  | { t: 'op'; from: string; op: Op }
  | { t: 'live'; from: string; stroke: Stroke | null }
  | { t: 'cursor'; from: string; p: { x: number; y: number } | null }
  | { t: 'ping' };

const SESSION_KEY = 'quickmath.board.shared';
// a closed tab isn't always reported by WebRTC: everyone pings, and silence means gone
const PING_MS = 2500, SILENT_MS = 9000;
const COLORS = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#e03131', '#5f3dc4'];
export const ROOM_PREFIX = 'quickmath-';

/** PeerJS options for a signalling server URL like "https://host:9000/path" (empty: PeerJS's public server). */
function serverOptions(url: string): PeerOptions {
  if (!url.trim()) return { debug: 1 };
  const u = new URL(url);
  const secure = u.protocol === 'https:';
  return { host: u.hostname, port: +(u.port || (secure ? 443 : 80)), path: u.pathname || '/', secure, debug: 1 };
}

export class Collab {
  state: CollabState = 'off';
  room = '';                     // the host's peer id
  me: Person;
  people = new Map<string, Person>();
  error = '';
  private peer: Peer | null = null;
  private conns = new Map<string, DataConnection>(); // host: one per guest; guest: just the host
  private liveTimer = 0;
  private pendingLive: Stroke | null | undefined;
  private lastCursor = 0;
  private lastHeard = new Map<string, number>();
  private pingTimer = 0;

  constructor(private board: Board, private opts: { server: () => string; onChange: () => void; notify: (msg: string) => void }) {
    const name = localStorage.getItem('quickmath.name') || `Guest ${Math.floor(Math.random() * 90 + 10)}`;
    this.me = { id: '', name, color: COLORS[Math.floor(Math.random() * COLORS.length)] };
    addEventListener('pagehide', () => { if (this.state !== 'off') this.reset(); });
  }

  private startPings() {
    clearInterval(this.pingTimer);
    this.pingTimer = window.setInterval(() => {
      this.send({ t: 'ping' });
      const now = Date.now();
      for (const [id, c] of this.conns) {
        if (now - (this.lastHeard.get(id) ?? now) > SILENT_MS) c.close(); // fires the close handlers
      }
    }, PING_MS);
  }
  private heard(id: string) { this.lastHeard.set(id, Date.now()); }

  get active() { return this.state === 'hosting' || this.state === 'joined'; }
  get link() { return this.room ? `${location.origin}${location.pathname}?room=${encodeURIComponent(this.room.slice(ROOM_PREFIX.length))}` : ''; }

  setName(name: string) {
    this.me.name = name.trim().slice(0, 32) || this.me.name;
    localStorage.setItem('quickmath.name', this.me.name);
    if (this.state === 'hosting') { this.people.set(this.me.id, { ...this.me }); this.broadcastPeople(); }
    else if (this.state === 'joined') this.send({ t: 'hello', name: this.me.name, color: this.me.color });
    this.opts.onChange();
  }

  // ------------------------------------------------------------ local board → others
  /** Board events: wire these to the board's onOp/onLive/onPointer. */
  localOp(op: Op) { if (this.active) this.send({ t: 'op', from: this.me.id, op }); }
  localLive(s: Stroke | null) {
    if (!this.active) return;
    // at most ~25 updates a second; the end of a stroke goes out at once
    this.pendingLive = s;
    if (s === null) { clearTimeout(this.liveTimer); this.liveTimer = 0; this.flushLive(); return; }
    if (!this.liveTimer) this.liveTimer = window.setTimeout(() => { this.liveTimer = 0; this.flushLive(); }, 40);
  }
  private flushLive() {
    if (this.pendingLive === undefined) return;
    this.send({ t: 'live', from: this.me.id, stroke: this.pendingLive });
    this.pendingLive = undefined;
  }
  localPointer(p: { x: number; y: number } | null) {
    if (!this.active) return;
    const now = performance.now();
    if (p && now - this.lastCursor < 40) return;
    this.lastCursor = now;
    this.send({ t: 'cursor', from: this.me.id, p: p && { x: Math.round(p.x), y: Math.round(p.y) } });
  }

  // ------------------------------------------------------------ sessions
  /** Share this board: become the host. */
  async host() {
    this.reset();
    this.state = 'connecting'; this.opts.onChange();
    const id = ROOM_PREFIX + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
    try {
      this.peer = await this.open(id);
    } catch (e) { this.fail(e); return; }
    this.me.id = id; this.room = id;
    this.people = new Map([[id, { ...this.me }]]);
    this.state = 'hosting';
    this.peer.on('connection', (c) => this.acceptGuest(c));
    this.startPings();
    this.opts.onChange();
  }

  /** Join someone's board by room code (the part after ?room=). */
  async join(code: string) {
    this.reset();
    this.state = 'connecting'; this.opts.onChange();
    const room = code.startsWith(ROOM_PREFIX) ? code : ROOM_PREFIX + code;
    try {
      this.peer = await this.open();
    } catch (e) { this.fail(e); return; }
    this.me.id = this.peer.id; this.room = room;
    const c = this.peer.connect(room, { reliable: true });
    const timer = window.setTimeout(() => { if (this.state === 'connecting') this.fail(new Error('The shared board did not answer. Is the link still open on the other side?')); }, 15000);
    c.on('open', () => {
      clearTimeout(timer);
      this.conns.set(room, c);
      this.heard(room);
      this.startPings();
      c.send({ t: 'hello', name: this.me.name, color: this.me.color } satisfies Msg);
    });
    c.on('data', (d) => { this.heard(room); this.fromHost(d as Msg); });
    c.on('close', () => this.hostLost());
    c.on('error', () => this.hostLost());
  }

  /** Stop sharing / leave. A guest gets their own board back. */
  leave() {
    const wasGuest = this.state === 'joined' || (this.state === 'disconnected' && this.me.id !== this.room);
    this.reset();
    if (wasGuest) this.board.useStorage(STORAGE_KEY, true);
    this.state = 'off'; this.room = '';
    this.opts.onChange();
  }

  private open(id?: string): Promise<Peer> {
    return new Promise((resolve, reject) => {
      const p = id ? new Peer(id, serverOptions(this.opts.server())) : new Peer(serverOptions(this.opts.server()));
      const t = window.setTimeout(() => { p.destroy(); reject(new Error('Could not reach the connection server.')); }, 15000);
      p.on('open', () => { clearTimeout(t); resolve(p); });
      p.on('error', (e) => {
        clearTimeout(t);
        if (this.state === 'connecting') { p.destroy(); reject(e); return; }
        // a guest's connection attempt to a room that's gone
        if ((e as { type?: string }).type === 'peer-unavailable' && this.state !== 'hosting') this.fail(new Error('This shared board is no longer open.'));
      });
      p.on('disconnected', () => { if (!p.destroyed) p.reconnect(); }); // lost the signalling server: data channels keep working
    });
  }

  private fail(e: unknown) {
    const msg = (e as { type?: string }).type === 'peer-unavailable' ? 'This shared board is no longer open.' : e instanceof Error ? e.message : String(e);
    this.reset();
    this.state = 'off'; this.error = msg;
    this.opts.notify(msg);
    this.opts.onChange();
  }

  private reset() {
    clearInterval(this.pingTimer); this.pingTimer = 0;
    this.lastHeard.clear();
    const conns = [...this.conns.values()];
    this.conns.clear(); // before closing, so our own close handlers see nothing to clean up
    for (const c of conns) c.close();
    this.peer?.destroy(); this.peer = null;
    for (const p of this.people.keys()) this.board.setRemoteLive(p, null);
    this.people.clear();
    this.error = '';
  }

  private send(m: Msg, except?: string) {
    for (const [id, c] of this.conns) if (id !== except && c.open) c.send(m);
  }

  // ------------------------------------------------------------ host side
  private acceptGuest(c: DataConnection) {
    c.on('data', (d) => {
      const m = d as Msg;
      this.heard(c.peer);
      if (m.t === 'ping') return;
      if (m.t === 'hello') {
        const isNew = !this.people.has(c.peer);
        this.people.set(c.peer, { id: c.peer, name: String(m.name).slice(0, 32), color: String(m.color) });
        if (isNew) {
          this.conns.set(c.peer, c);
          c.send({ t: 'snapshot', strokes: this.board.strokes, people: [...this.people.values()] } satisfies Msg);
          this.opts.notify(`${m.name} joined`);
        }
        this.broadcastPeople();
        this.opts.onChange();
        return;
      }
      if (!this.conns.has(c.peer)) return;
      // trust only the connection, not the message, for who sent it
      if (m.t === 'op' || m.t === 'live' || m.t === 'cursor') {
        const fixed = { ...m, from: c.peer } as Msg;
        this.handle(fixed);
        this.send(fixed, c.peer);
      }
    });
    const gone = () => {
      if (!this.conns.has(c.peer)) return;
      this.conns.delete(c.peer);
      const p = this.people.get(c.peer);
      this.people.delete(c.peer);
      this.board.setRemoteLive(c.peer, null);
      if (p) this.opts.notify(`${p.name} left`);
      this.broadcastPeople();
      this.opts.onChange();
    };
    c.on('close', gone);
    c.on('error', gone);
  }

  private broadcastPeople() {
    this.send({ t: 'people', people: [...this.people.values()].map(({ cursor: _c, ...p }) => p) });
  }

  // ------------------------------------------------------------ guest side
  private fromHost(m: Msg) {
    if (m.t === 'snapshot') {
      // the shared board replaces the view; the guest's own board stays saved and comes back on leave
      this.board.useStorage(SESSION_KEY, false);
      this.board.replaceAll(m.strokes);
      this.setPeople(m.people);
      this.state = 'joined';
      this.opts.onChange();
      return;
    }
    if (m.t === 'people') { this.setPeople(m.people); this.opts.onChange(); return; }
    if (m.t === 'ping') return;
    this.handle(m);
  }

  private setPeople(list: Person[]) {
    const old = this.people;
    this.people = new Map(list.map((p) => [p.id, { ...p, cursor: old.get(p.id)?.cursor }]));
    for (const id of old.keys()) if (!this.people.has(id)) this.board.setRemoteLive(id, null);
  }

  private hostLost() {
    if (this.state !== 'joined' && this.state !== 'connecting') return;
    clearInterval(this.pingTimer); this.pingTimer = 0;
    this.conns.clear();
    if (this.state === 'connecting') { this.fail(new Error('Could not connect to the shared board.')); return; }
    this.state = 'disconnected';
    for (const id of this.people.keys()) if (id !== this.me.id) { this.board.setRemoteLive(id, null); this.people.get(id)!.cursor = null; }
    this.opts.notify('The shared board was closed by its host.');
    this.opts.onChange();
  }

  // ------------------------------------------------------------ both
  private handle(m: Msg) {
    if (m.t === 'op') {
      this.board.applyRemote(m.op);
      if (m.op.t === 'add') this.board.setRemoteLive(m.from, null);
    } else if (m.t === 'live') {
      this.board.setRemoteLive(m.from, m.stroke);
    } else if (m.t === 'cursor') {
      const p = this.people.get(m.from);
      if (p) p.cursor = m.p;
    }
  }
}
