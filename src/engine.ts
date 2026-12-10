// In-browser inference: MiniCPM-OCR (GGUF) through wllama (llama.cpp → WebAssembly + WebGPU).
import { CacheManager, Wllama } from '@wllama/wllama';
import wasmUrl from '@wllama/wllama/esm/wasm/wllama.wasm?url';

export type EngineState = 'idle' | 'loading' | 'ready' | 'error';

export interface ModelChoice {
  id: string;
  label: string;
  file: string;
  sizeMB: number;
}

export const MODELS: ModelChoice[] = [
  { id: 'q4', label: 'Q4_0 · fast (500 MB)', file: 'MiniCPM-OCR-1_0-Q4_0.gguf', sizeMB: 501 },
  { id: 'q8', label: 'Q8_0 · more accurate (810 MB)', file: 'MiniCPM-OCR-1_0-Q8_0.gguf', sizeMB: 812 },
];
export const MMPROJ_FILE = 'mmproj-model-f16-4x.gguf';
export const MMPROJ_MB = 901;

export type ContentPart = { type: 'text'; text: string } | { type: 'image'; data: ArrayBuffer };
export interface Message { role: 'user' | 'assistant'; content: string | ContentPart[] }

export interface RunOptions {
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onText?(delta: string, full: string): void;
}
export interface RunResult { text: string; tokens: number; ms: number; ttftMs: number; aborted: boolean }

type Listener = () => void;

export class Engine {
  state: EngineState = 'idle';
  progress = 0;          // 0..1 while downloading
  progressLabel = '';
  error = '';
  backend: 'webgpu' | 'cpu' = 'cpu';
  backendNote = '';      // why the CPU is used, if it is
  modelId = '';
  private w: Wllama | null = null;
  private listeners = new Set<Listener>();
  private queue: Promise<unknown> = Promise.resolve();
  private loading: Promise<void> | null = null;

  subscribe(fn: Listener) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit() { this.listeners.forEach((f) => f()); }

  get ready() { return this.state === 'ready'; }

  /** Load (or switch) the model. Files come from `baseUrl` and are cached in browser storage. */
  load(model: ModelChoice, baseUrl: string): Promise<void> {
    if (this.loading) return this.loading;
    if (this.state === 'ready' && this.modelId === model.id) return Promise.resolve();
    this.loading = this.doLoad(model, baseUrl).finally(() => { this.loading = null; });
    return this.loading;
  }

  private async doLoad(model: ModelChoice, baseUrl: string) {
    this.state = 'loading'; this.progress = 0; this.error = ''; this.progressLabel = 'Starting…'; this.emit();
    try {
      if (this.w) { await this.w.exit(); this.w = null; }
      const w = new Wllama({ default: wasmUrl }, {
        suppressNativeLog: true,
        allowOffline: true,
        logger: { debug() {}, log() {}, warn: console.warn, error: console.error },
      });
      await this.detectBackend(w);
      const base = new URL(baseUrl, location.href).href.replace(/\/?$/, '/');
      await w.loadModelFromUrl(
        { url: base + model.file, mmprojUrl: base + MMPROJ_FILE },
        {
          n_ctx: 8192,
          n_gpu_layers: this.backend === 'webgpu' ? 999 : 0,
          mmproj_offload: this.backend === 'webgpu',
          // wllama always stores downloads in browser storage (OPFS); useCache only decides
          // whether an existing copy is reused, so always reuse it
          useCache: true,
          progressCallback: ({ loaded, total }: { loaded: number; total: number }) => {
            this.progress = total ? loaded / total : 0;
            this.progressLabel = `Downloading ${(loaded / 1e6).toFixed(0)} / ${(total / 1e6).toFixed(0)} MB`;
            if (total && loaded >= total) this.progressLabel = 'Initializing on ' + (this.backend === 'webgpu' ? 'GPU' : 'CPU') + '…';
            this.emit();
          },
        } as Parameters<Wllama['loadModelFromUrl']>[1],
      );
      this.w = w;
      this.modelId = model.id;
      this.state = 'ready'; this.progress = 1; this.progressLabel = '';
    } catch (e) {
      this.state = 'error';
      this.error = e instanceof Error ? e.message : String(e);
    }
    this.emit();
    if (this.state === 'error') throw new Error(this.error);
  }

  /** Size in bytes of the model files kept in browser storage. */
  async cachedBytes(): Promise<number> {
    const files = await new CacheManager().list();
    return files.reduce((n, f) => n + f.size, 0);
  }

  /** Delete downloaded model files from browser storage (unloads the model). */
  async clearCache() {
    if (this.loading) await this.loading.catch(() => {});
    if (this.w) { await this.w.exit(); this.w = null; }
    await new CacheManager().clear();
    this.state = 'idle'; this.modelId = ''; this.emit();
  }

  /**
   * Use WebGPU only with a hardware adapter. Chromium can expose a software
   * fallback (SwiftShader) that is slower than the CPU path.
   */
  private async detectBackend(w: Wllama) {
    this.backend = 'cpu';
    if (!w.isSupportWebGPU()) { this.backendNote = 'WebGPU is not available in this browser'; return; }
    try {
      const gpu = (navigator as unknown as { gpu?: { requestAdapter(): Promise<{ info?: { isFallbackAdapter?: boolean }; isFallbackAdapter?: boolean } | null> } }).gpu;
      const adapter = await gpu?.requestAdapter();
      if (!adapter) { this.backendNote = 'No WebGPU adapter found'; return; }
      if (adapter.info?.isFallbackAdapter || adapter.isFallbackAdapter) { this.backendNote = 'Only a software WebGPU adapter is available'; return; }
      this.backend = 'webgpu'; this.backendNote = '';
    } catch {
      this.backendNote = 'WebGPU adapter request failed';
    }
  }

  /** Runs one chat completion. Requests are serialized: the model handles one at a time. */
  run(messages: Message[], opts: RunOptions = {}): Promise<RunResult> {
    const job = this.queue.then(() => this.exec(messages, opts));
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async exec(messages: Message[], opts: RunOptions): Promise<RunResult> {
    if (!this.w) throw new Error('Model is not loaded');
    const t0 = performance.now();
    let ttft = 0, text = '', tokens = 0, aborted = false;
    if (opts.signal?.aborted) return { text, tokens, ms: 0, ttftMs: 0, aborted: true };
    try {
      await this.w.createChatCompletion({
        // wllama takes image bytes as ArrayBuffer; it may transfer them, so pass copies
        messages: messages.map((m) => ({
          role: m.role,
          content: typeof m.content === 'string' ? m.content
            : m.content.map((p) => (p.type === 'image' ? { type: 'image' as const, data: p.data.slice(0) } : p)),
        })) as never,
        temperature: opts.temperature ?? 0,
        max_tokens: opts.maxTokens ?? 1024,
        abortSignal: opts.signal,
        stream: true,
        onData: (chunk: { choices?: { delta?: { content?: string | null } }[] }) => {
          const d = chunk.choices?.[0]?.delta?.content;
          if (!d) return;
          if (!ttft) ttft = performance.now() - t0;
          tokens++;
          text += d;
          opts.onText?.(d, text);
        },
      });
    } catch (e) {
      if (opts.signal?.aborted || (e instanceof Error && /abort/i.test(e.name + e.message))) aborted = true;
      else throw e;
    }
    return { text, tokens, ms: performance.now() - t0, ttftMs: ttft, aborted };
  }
}
