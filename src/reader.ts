// Client for the handwriting reader worker (screen2tex). Small, fast, reads only:
// solving is done by the calculator, conversation by the optional MiniCPM assistant.
import type { ReaderReply, ReaderRequest } from './reader.worker';

export interface ReaderChoice { id: string; label: string; short: string; sizeMB: number; url: string }

/** Readers. 'minicpm' reads with the assistant model itself (big download, no extra files). */
export const READERS: ReaderChoice[] = [
  { id: 's2t104', label: 'screen2tex 104M · most accurate (170 MB)', short: 'screen2tex-104m', sizeMB: 170, url: 'https://huggingface.co/wei2hu0/screen2tex-student-104m/resolve/main/' },
  { id: 's2t', label: 'screen2tex 21M · smallest (51 MB)', short: 'screen2tex', sizeMB: 51, url: 'https://huggingface.co/wei2hu0/screen2tex-student/resolve/main/' },
  { id: 'minicpm', label: 'MiniCPM-OCR · the assistant model (1.4 GB)', short: 'MiniCPM-OCR', sizeMB: 1400, url: '' },
];

type Listener = () => void;

export class Reader {
  state: 'idle' | 'loading' | 'ready' | 'error' = 'idle';
  progress = 0;
  progressLabel = '';
  error = '';
  modelId = '';
  private worker: Worker | null = null;
  private seq = 0;
  private waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private listeners = new Set<Listener>();
  private loading: Promise<void> | null = null;
  private loadingKey = '';

  subscribe(fn: Listener) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit() { this.listeners.forEach((f) => f()); }
  get ready() { return this.state === 'ready'; }

  private call<T>(req: Omit<ReaderRequest, 'id'>, transfer: Transferable[] = []): Promise<T> {
    if (!this.worker) {
      this.worker = new Worker(new URL('./reader.worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (e: MessageEvent<ReaderReply>) => {
        const m = e.data;
        if ('progress' in m) { this.progress = m.progress; this.progressLabel = m.label; this.emit(); return; }
        const w = this.waiting.get(m.id); if (!w) return;
        this.waiting.delete(m.id);
        if (m.ok) w.resolve(m.result); else w.reject(new Error(m.error));
      };
    }
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.worker!.postMessage({ ...req, id }, transfer);
    });
  }

  /** Load a reader. `base` overrides where its files come from (default: Hugging Face). */
  load(choice: ReaderChoice, base = ''): Promise<void> {
    const url = new URL(base || choice.url, location.href).href.replace(/\/?$/, '/');
    const key = choice.id + '|' + url;
    if (this.state === 'ready' && this.loadingKey === key) return Promise.resolve();
    if (this.loading && this.loadingKey === key) return this.loading;
    this.loadingKey = key;
    this.state = 'loading'; this.progress = 0; this.progressLabel = 'Starting reader…'; this.error = ''; this.emit();
    this.loading = this.call<void>({ op: 'load', base: url } as Omit<ReaderRequest, 'id'>)
      .then(() => { this.state = 'ready'; this.modelId = choice.id; })
      .catch((e: Error) => { this.state = 'error'; this.error = e.message; throw e; })
      .finally(() => { this.loading = null; this.emit(); });
    return this.loading;
  }

  /** Read one image (PNG bytes) into LaTeX. */
  read(png: ArrayBuffer): Promise<{ text: string; ms: number }> {
    const copy = png.slice(0);
    return this.call({ op: 'read', png: copy } as Omit<ReaderRequest, 'id'>, [copy]);
  }

  cachedBytes(): Promise<number> { return this.call<number>({ op: 'cached' } as Omit<ReaderRequest, 'id'>).catch(() => 0); }
  async clearCache() {
    await this.call({ op: 'clear' } as Omit<ReaderRequest, 'id'>);
    this.state = 'idle'; this.modelId = ''; this.loadingKey = ''; this.emit();
  }
}
