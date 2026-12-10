import 'katex/dist/katex.min.css';
import './style.css';
import { Board, isTyping, type Rect, type Stroke, type Tool } from './board';
import { READERS, Reader } from './reader';
import { glyphCount, readRows, splitLines } from './lines';
import { splitImageLines } from './imagelines';
import { Collab } from './collab';
import { Engine, MODELS, MMPROJ_MB, type Message } from './engine';
import { answerValue, calcHint, calcTex, calculate, checkAntiderivative, compareAnswer, expectedExprs, expectedValues, explainPrompt, finalTex, matches, solved, type CalcResult } from './calc';
import { icon } from './icons';
import { escapeHtml, normalizeRead, renderLines, renderMarkdown, renderTex, splitSteps } from './render';

// ====================================================================== settings
interface Settings {
  modelId: string; baseUrl: string; autoLoad: boolean; solveTemp: number; maxTokens: number; signal: string;
  reader: string;          // handwriting reader: READERS id ('minicpm' = the assistant model reads too)
  readerBase: string;      // folder with the reader models (subfolders per model); empty = Hugging Face
  assistantOk: boolean;    // the user agreed to download the assistant model
  scribbleErase: boolean;
  lassoSelect: boolean;    // a pen loop around writing selects it
  theme: 'system' | 'light' | 'dark';
}
const SETTINGS_KEY = 'quickmath.settings.v1';
const REPO_URL = 'https://github.com/danielfvm/QuickMath';
// the assistant's GGUF files (Apache-2.0); set Settings → Assistant location to host them yourself
const ASSISTANT_URL = 'https://huggingface.co/openbmb/MiniCPM-OCR-1.0-gguf/resolve/main/';
const settings: Settings = {
  modelId: 'q4', baseUrl: ASSISTANT_URL, autoLoad: false, solveTemp: 0.2, maxTokens: 2048, signal: '',
  reader: 's2t104', readerBase: '', assistantOk: false, scribbleErase: true, lassoSelect: false, theme: 'system',
  ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}'),
};
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
const currentModel = () => MODELS.find((m) => m.id === settings.modelId) ?? MODELS[0];
const currentReader = () => READERS.find((r) => r.id === settings.reader) ?? READERS[0];
const usesSmallReader = () => currentReader().id !== 'minicpm';
const assistantGB = () => ((currentModel().sizeMB + MMPROJ_MB) / 1000).toFixed(1);

// ====================================================================== prompts
type Kind = 'latex' | 'solve' | 'ask';
const PROMPTS = {
  latex: 'Transcribe the handwritten math in this image into LaTeX. Output only the LaTeX code, no explanation.',
};

// Solve and Ask work in two stages: first the model transcribes the selection to LaTeX
// (its strongest skill, greedy), then it solves from that text. Given the image directly,
// it sometimes drops into its OCR mode ("I carefully scan the image…") and only transcribes.
// The short wording matters: longer formatting instructions made answers worse, and
// without "Use LaTeX" math often comes back as plain text.
// The model can't do arithmetic reliably and doesn't use tool calls, so the app runs the
// calculator itself and puts the exact values in the prompt for the model to explain.
function solvePrompt(card: Card): string {
  // the calculator worked out what is asked (e.g. "f_y = ?"): the model only explains its derivation
  const explain = explainPrompt(card.calc, card.kind === 'ask' ? card.turns[0].q : undefined);
  if (explain) return explain;
  // one display formula per handwritten line, so separate lines don't read as one equation
  const tex = (card.read ?? '').split('\n').map((l) => `$$${l}$$`).join('\n');
  const hint = calcHint(card.calc);
  const tail = hint ? `\n\n${hint}` : '';
  // Ask also gets the picture (see buildMessages): the reader reads one formula and drops labels, diagrams and arrows
  // (the reader's text isn't repeated: for a diagram it is garbled and the model argued with it)
  if (card.kind === 'ask') return `Question about this drawing: ${card.turns[0].q}\n\nAnswer step by step. Use LaTeX for math.${tail}`;
  // the calculator's own working, for the model to put into words
  const steps = card.calc?.steps;
  if (steps?.length) return `Explain step by step how to solve\n\n${tex}\n\nUse LaTeX for math. Use these steps from a calculator (they are all correct):\n${steps.map((x) => `- ${x}`).join('\n')}\n- final answer: $${finalTex(card.calc)}$`;
  return `Solve this step by step. Use LaTeX for math.\n\n${tex}${tail}`;
}

/** Compare the model's final answer with the calculator: 'match' | 'mismatch' | undefined. */
async function checkAnswer(card: Card, text: string): Promise<Turn['check']> {
  const expected = expectedValues(card.calc);
  const exprs = expectedExprs(card.calc);
  const st = splitSteps(text);
  const src = st.answer?.body || text;
  const maths = [...src.matchAll(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^$\n]+?)\$/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]);
  // an indefinite integral: differentiate the answer and compare with the integrand. This also
  // works when the calculator found no antiderivative itself, and allows any constant.
  if (card.read && /\\int/.test(card.read)) {
    let sawWrong = false;
    for (const m of (maths.length ? maths : [src]).slice(-3).reverse()) {
      const r = await checkAntiderivative(m, card.read);
      if (r) return 'match';
      if (r === false) sawWrong = true;
    }
    if (sawWrong) return 'mismatch';
  }
  if (!expected.length && !exprs.length) return undefined;
  if (exprs.length) {
    // symbolic result (e.g. a derivative): does any of the last formulas equal it?
    let sawWrong = false;
    for (const m of (maths.length ? maths : [src]).slice(-3).reverse()) {
      const r = await compareAnswer(m, exprs);
      if (r) return 'match';
      if (r === false) sawWrong = true;
    }
    return sawWrong ? 'mismatch' : undefined;
  }
  const last = maths.length ? maths[maths.length - 1] : src.replace(/[*_]/g, '');
  const v = await answerValue(last);
  if (v === null) return undefined;
  return matches(v, expected) ? 'match' : 'mismatch';
}
const KIND_LABEL: Record<Kind, string> = { latex: 'LaTeX', solve: 'Solution', ask: 'Question' };

// ====================================================================== DOM
const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
const h = (html: string) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild as HTMLElement; };

document.querySelector('#app')!.innerHTML = `
  <canvas id="board" aria-label="Drawing canvas"></canvas>
  <div id="cursors" aria-hidden="true"></div>
  <div id="empty-hint" class="empty-hint">
    <div class="eh-title">Write some math</div>
    <div class="eh-text">Draw with the pen, then press <kbd>V</kbd> and drag around the formula.<br/>Then choose <b>Solve</b>, <b>LaTeX</b> or <b>Ask</b>.</div>
  </div>

  <header class="topbar">
    <div class="brand"><span class="logo">∫</span><span class="brand-name">QuickMath</span></div>
    <div id="model-chip" class="model-chip"></div>
    <div class="spacer"></div>
    <button class="share-btn" id="btn-share" title="Work together on this board"></button>
    <a class="icon-btn" id="btn-repo" href="${REPO_URL}" target="_blank" rel="noopener" title="Source code on GitHub">${icon('github')}</a>
    <button class="icon-btn" id="btn-theme" title="Switch theme"><span class="i-moon">${icon('moon')}</span><span class="i-sun">${icon('sun')}</span></button>
    <button class="icon-btn" id="btn-help" title="Shortcuts (?)">${icon('help')}</button>
    <button class="icon-btn" id="btn-settings" title="Settings">${icon('settings')}</button>
    <button class="icon-btn" id="btn-panel" title="Toggle results panel">${icon('panel')}</button>
  </header>

  <nav class="toolbar" aria-label="Tools">
    <button data-tool="select" title="Select (V)">${icon('select')}</button>
    <button data-tool="pen" title="Pen (P or B)">${icon('pen')}</button>
    <button data-tool="highlighter" title="Highlighter (H)">${icon('highlighter')}</button>
    <button data-tool="eraser" title="Eraser (E)">${icon('eraser')}</button>
    <button data-tool="pan" title="Pan (hold Space)">${icon('pan')}</button>
    <div class="tb-sep"></div>
    <div class="swatches" id="swatches"></div>
    <div class="sizes" id="sizes"></div>
    <div class="tb-sep"></div>
    <button id="btn-undo" title="Undo (Ctrl+Z)">${icon('undo')}</button>
    <button id="btn-redo" title="Redo (Ctrl+Shift+Z)">${icon('redo')}</button>
    <button id="btn-clear" title="Clear canvas">${icon('trash')}</button>
  </nav>

  <div id="sel-bar" class="sel-bar" hidden>
    <button class="primary" data-act="solve" title="Solve step by step (S)">${icon('sparkles', 16)}<span>Solve</span></button>
    <button data-act="latex" title="Convert to LaTeX (L)">${icon('tex', 16)}<span>LaTeX</span></button>
    <button data-act="ask" title="Ask a question (Q)">${icon('ask', 16)}<span>Ask</span></button>
    <span class="sb-sep"></span>
    <button data-act="delete" class="ghost" title="Delete (Del)">${icon('trash', 16)}</button>
  </div>
  <form id="ask-box" class="ask-box" hidden>
    <input name="q" placeholder="Ask about the selection… e.g. “what is the derivative?”" autocomplete="off" />
    <button type="submit" title="Ask">${icon('send', 16)}</button>
  </form>

  <aside id="panel" class="panel">
    <div class="panel-head">
      <div class="ph-title">Results <span id="count" class="count"></span></div>
      <button class="text-btn" id="btn-clear-results" title="Remove all results">Clear</button>
    </div>
    <div id="cards" class="cards"></div>
    <div id="panel-empty" class="panel-empty">
      <div class="pe-icon">${icon('sparkles', 28)}</div>
      <p>Select handwriting on the canvas and run <b>Solve</b>, <b>LaTeX</b> or <b>Ask</b>.</p>
      <p class="muted">Everything runs on your device. Nothing is uploaded.</p>
    </div>
  </aside>

  <dialog id="dlg-settings" class="dialog"></dialog>
  <dialog id="dlg-share" class="dialog"></dialog>
  <dialog id="dlg-help" class="dialog">
    <h2>Shortcuts</h2>
    <table class="keys">
      <tr><td><kbd>P</kbd> <kbd>B</kbd></td><td>Pen</td><td><kbd>H</kbd></td><td>Highlighter</td></tr>
      <tr><td><kbd>E</kbd></td><td>Eraser</td><td><kbd>V</kbd></td><td>Select</td></tr>
      <tr><td><kbd>Space</kbd> drag</td><td>Pan</td><td><kbd>Ctrl</kbd> + wheel or drag</td><td>Zoom</td></tr>
      <tr><td><kbd>Ctrl Z</kbd></td><td>Undo</td><td><kbd>Ctrl Shift Z</kbd></td><td>Redo</td></tr>
      <tr><td><kbd>Ctrl A</kbd></td><td>Select all</td><td><kbd>Del</kbd></td><td>Delete selection</td></tr>
      <tr><td><kbd>S</kbd></td><td>Solve selection</td><td><kbd>L</kbd></td><td>LaTeX of selection</td></tr>
      <tr><td><kbd>Q</kbd></td><td>Ask about selection</td><td><kbd>0</kbd></td><td>Reset zoom</td></tr>
      <tr><td><kbd>Ctrl C</kbd> <kbd>Ctrl X</kbd></td><td>Copy / cut selection</td><td><kbd>Ctrl V</kbd></td><td>Paste at the pointer</td></tr>
      <tr><td><kbd>Esc</kbd></td><td>Deselect</td><td></td><td></td></tr>
    </table>
    <p class="muted">Middle mouse or right drag pans too. Pinch with two fingers on touch screens. The back end of a stylus erases. Scribble over writing with the pen to erase it (can be turned off in Settings). Circling writing with the pen can select it (turn on in Settings).</p>
    <p class="muted">QuickMath is open source: <a href="${REPO_URL}" target="_blank" rel="noopener">${REPO_URL.replace('https://', '')}</a></p>
    <form method="dialog"><button class="btn">Close</button></form>
  </dialog>
  <div id="toast" class="toast" hidden></div>
`;

const engine = new Engine();   // MiniCPM: the AI assistant (Ask, explanations, follow-ups)
const reader = new Reader();   // screen2tex: reads handwriting
const selBar = $('#sel-bar');
const askBox = $<HTMLFormElement>('#ask-box');
const emptyHint = $('#empty-hint');

const board = new Board($<HTMLCanvasElement>('#board'), {
  onSelectionChange: (_r, s) => positionSelBar(s),
  onHistoryChange: (u, r) => {
    $<HTMLButtonElement>('#btn-undo').disabled = !u;
    $<HTMLButtonElement>('#btn-redo').disabled = !r;
    updateEmptyHint();
  },
  onOp: (op) => collab.localOp(op),
  onLive: (s) => collab.localLive(s),
  onPointer: (p) => collab.localPointer(p),
});
board.setTool('pen');
board.scribbleErase = settings.scribbleErase;
board.lassoSelect = settings.lassoSelect;

// ====================================================================== light / dark
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const isDark = () => settings.theme === 'dark' || (settings.theme === 'system' && systemDark.matches);
function applyTheme() {
  if (settings.theme === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = settings.theme;
  document.querySelector('#btn-theme')?.setAttribute('title', isDark() ? 'Switch to light mode' : 'Switch to dark mode');
  board.invalidate();
}
applyTheme();
systemDark.addEventListener('change', applyTheme);
$('#btn-theme').addEventListener('click', () => {
  settings.theme = isDark() ? 'light' : 'dark';
  saveSettings();
  applyTheme();
});
updateEmptyHint();
$<HTMLButtonElement>('#btn-undo').disabled = true;
$<HTMLButtonElement>('#btn-redo').disabled = true;

function updateEmptyHint() { emptyHint.hidden = board.strokes.length > 0; }

function toast(msg: string, ms = 1800) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout((t as unknown as { _t: number })._t);
  (t as unknown as { _t: number })._t = window.setTimeout(() => (t.hidden = true), ms);
}

// ====================================================================== toolbar
const PEN_COLORS = ['ink', '#1c7ed6', '#e03131', '#2f9e44'];
const HL_COLORS = ['#ffd43b', '#8ce99a', '#ffa8d5', '#a5d8ff'];
const PEN_SIZES = [2, 3, 5];
const HL_SIZES = [14, 22, 32];

function renderToolOptions() {
  const t = board.tool;
  const sw = $('#swatches'), sz = $('#sizes');
  const show = t === 'pen' || t === 'highlighter';
  sw.hidden = sz.hidden = !show;
  if (!show) return;
  const colors = t === 'pen' ? PEN_COLORS : HL_COLORS;
  const cur = t === 'pen' ? board.penColor : board.hlColor;
  sw.innerHTML = colors.map((c) => `<button class="swatch${c === cur ? ' on' : ''}" data-color="${c}" title="${c === 'ink' ? 'Ink' : c}" style="--c:${c === 'ink' ? 'var(--ink)' : c}"></button>`).join('');
  const sizes = t === 'pen' ? PEN_SIZES : HL_SIZES;
  const curS = t === 'pen' ? board.penSize : board.hlSize;
  sz.innerHTML = sizes.map((s, i) => `<button class="size${s === curS ? ' on' : ''}" data-size="${s}" title="${['Thin', 'Medium', 'Thick'][i]}"><i style="--d:${4 + i * 4}px"></i></button>`).join('');
}

function setTool(t: Tool) {
  board.setTool(t);
  document.querySelectorAll<HTMLButtonElement>('.toolbar [data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
  renderToolOptions();
  hideAsk();
}
setTool('pen');

$('.toolbar').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  if (b.dataset.tool) setTool(b.dataset.tool as Tool);
  else if (b.dataset.color) { if (board.tool === 'pen') board.penColor = b.dataset.color; else board.hlColor = b.dataset.color; renderToolOptions(); }
  else if (b.dataset.size) { if (board.tool === 'pen') board.penSize = +b.dataset.size; else board.hlSize = +b.dataset.size; renderToolOptions(); }
  else if (b.id === 'btn-undo') board.undo();
  else if (b.id === 'btn-redo') board.redo();
  else if (b.id === 'btn-clear') { if (board.strokes.length && confirm('Clear the whole canvas? You can undo this.')) board.clearAll(); }
});

// ====================================================================== selection bar
function positionSelBar(s: Rect | null) {
  if (!s || board.selection.size === 0) { selBar.hidden = true; hideAsk(); return; }
  selBar.hidden = false;
  const bw = selBar.offsetWidth, bh = selBar.offsetHeight;
  const vw = window.innerWidth;
  let x = s.x + s.w / 2 - bw / 2;
  let y = s.y - bh - 18;
  if (y < 64) y = s.y + s.h + 18;
  x = Math.max(80, Math.min(x, vw - bw - (document.body.classList.contains('panel-open') ? 440 : 16)));
  selBar.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  if (!askBox.hidden) askBox.style.transform = `translate(${Math.round(x)}px, ${Math.round(y + bh + 8)}px)`;
}

function hideAsk() { askBox.hidden = true; }
function showAsk() {
  askBox.hidden = false;
  const m = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(selBar.style.transform);
  if (m) askBox.style.transform = `translate(${m[1]}px, ${+m[2] + selBar.offsetHeight + 8}px)`;
  const inp = askBox.querySelector('input')!;
  inp.value = '';
  inp.focus();
}

selBar.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest('button');
  if (!b) return;
  const act = b.dataset.act!;
  if (act === 'delete') board.deleteSelection();
  else if (act === 'ask') showAsk();
  else void runOnSelection(act as Kind);
});
askBox.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = (askBox.querySelector('input')!.value || '').trim();
  if (!q) return;
  hideAsk();
  void runOnSelection('ask', q);
});
askBox.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideAsk(); });

// ====================================================================== results
interface Turn {
  q?: string; a: string; status: 'queued' | 'loading' | 'reading' | 'running' | 'done' | 'stopped' | 'error';
  stats?: string; error?: string; check?: 'match' | 'mismatch';
  needsAssistant?: boolean; // waiting for the user to allow the assistant download
}
interface Card {
  id: string; kind: Kind; created: number;
  img: string;            // data URL of the exact image the model saw
  rect: Rect;             // world-space region of the source handwriting
  prompt: string;
  turns: Turn[];
  latex?: string;         // edited LaTeX (latex cards)
  read?: string;          // solve/ask: the LaTeX the model read from the image (user can correct it)
  readMs?: number;
  calc?: CalcResult;      // exact result from the in-browser calculator
  explain?: boolean;      // solve cards the calculator solved: the user asked for the AI explanation too
  readBy?: string;        // which reader read the handwriting
  strokes?: Stroke[];     // the selected strokes (this session only): lets the reader split lines
  editingRead?: boolean;
  ctrl?: AbortController;
  el?: HTMLElement;
}
const CARDS_KEY = 'quickmath.results.v1';
let cards: Card[] = [];
try { cards = JSON.parse(localStorage.getItem(CARDS_KEY) ?? '[]'); } catch { cards = []; }
for (const c of cards) for (const t of c.turns) if (t.status !== 'done' && t.status !== 'error') t.status = 'stopped';

function persistCards() {
  const data = cards.slice(0, 40).map(({ el: _el, ctrl: _c, strokes: _s, ...rest }) => rest);
  try { localStorage.setItem(CARDS_KEY, JSON.stringify(data)); } catch { /* quota */ }
}

const cardsEl = $('#cards');
function updateCount() {
  $('#count').textContent = cards.length ? String(cards.length) : '';
  $('#panel-empty').hidden = cards.length > 0;
}

function dataUrlToBuffer(url: string): ArrayBuffer {
  const bin = atob(url.split(',')[1]);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8.buffer;
}
async function blobUrlToDataUrl(url: string): Promise<string> {
  const b = await (await fetch(url)).blob();
  return new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result as string); r.readAsDataURL(b); });
}

async function runOnSelection(kind: Kind, question?: string) {
  const sel = board.selectedStrokes();
  const exp = await board.exportRegion(sel);
  if (!exp) { toast('Select some pen strokes first (highlighter is ignored).'); return; }
  const img = await blobUrlToDataUrl(exp.url);
  URL.revokeObjectURL(exp.url);
  await startCard(kind, img, exp.rect, question, sel.filter((s) => s.kind === 'pen').map((s) => structuredClone(s)));
}

/** New result card for an image (a data URL); also the test hook for feeding a picture directly. */
async function startCard(kind: Kind, img: string, rect: Rect, question?: string, strokes?: Stroke[]) {
  const prompt = kind === 'latex' ? PROMPTS.latex : '';
  const card: Card = { id: Math.random().toString(36).slice(2), kind, created: Date.now(), img, rect, prompt, turns: [{ q: question, a: '', status: 'queued' }], strokes };
  cards.unshift(card);
  openPanel(true);
  mountCard(card, true);
  updateCount();
  await runTurn(card, 0);
}

function buildMessages(card: Card, upto: number): Message[] {
  // Ask, and follow-up questions on any card, also get the picture: a question may be about
  // labels or a part of the drawing the reader didn't pass on
  const askWithImage = card.read !== undefined && ((card.kind === 'ask' && !explainPrompt(card.calc, card.turns[0].q)) || upto > 0);
  const msgs: Message[] = [askWithImage
    ? { role: 'user', content: [{ type: 'image', data: dataUrlToBuffer(card.img) }, { type: 'text', text: solvePrompt(card) }] }
    : card.read !== undefined
    ? { role: 'user', content: solvePrompt(card) }
    // LaTeX cards (and results saved by an older version) send the image itself
    : { role: 'user', content: [{ type: 'image', data: dataUrlToBuffer(card.img) }, { type: 'text', text: card.prompt }] }];
  for (let i = 0; i < upto; i++) {
    msgs.push({ role: 'assistant', content: card.turns[i].a || (i === 0 ? calcSolutionMd(card) : '') });
    msgs.push({ role: 'user', content: card.turns[i + 1].q ?? '' });
  }
  return msgs;
}

class NeedsAssistant extends Error {}

/** Read the card's handwriting: { LaTeX lines, raw output, ms }. */
async function readCard(card: Card, signal: AbortSignal): Promise<{ text: string; raw: string; ms: number } | null> {
  if (!usesSmallReader()) {
    const r = await engine.run([{ role: 'user', content: [{ type: 'image', data: dataUrlToBuffer(card.img) }, { type: 'text', text: PROMPTS.latex }] }],
      { temperature: 0, maxTokens: 512, signal });
    return r.aborted ? null : { text: r.text, raw: r.text, ms: r.ms };
  }
  const t0 = performance.now();
  // a fresh export at the reader's resolution when the strokes are at hand, else the card's image
  const exportFor = async (strokes: Stroke[]) => {
    const e = await board.exportRegion(strokes, { area: 80000, minPx: 2.5 });
    if (!e) return null;
    URL.revokeObjectURL(e.url);
    return e.png;
  };
  const wholePng = (card.strokes?.length ? await exportFor(card.strokes) : null) ?? dataUrlToBuffer(card.img);
  const whole = await reader.read(wholePng);
  if (signal.aborted) return null;
  let rows = readRows(whole.text);
  let raw = whole.text;
  // these readers read one formula per image: read several lines one by one, split by
  // strokes when we have them, else by blobs of ink in the image
  if (rows.length > 1) {
    let pngs: (ArrayBuffer | null)[] | null = null;
    if (card.strokes && card.strokes.length >= rows.length) {
      const lines = splitLines(card.strokes, rows.length, rows.map(glyphCount));
      if (lines.length === rows.length) pngs = await Promise.all(lines.map(exportFor));
    } else {
      pngs = await splitImageLines(wholePng, rows.length, rows.map(glyphCount)).catch(() => null);
    }
    if (pngs && pngs.every(Boolean)) {
      const parts: string[] = [];
      for (const png of pngs) {
        if (signal.aborted) break;
        parts.push((await reader.read(png!)).text.trim());
      }
      if (signal.aborted) return null;
      if (parts.length === rows.length && parts.every(Boolean)) {
        rows = parts;
        raw += `\n\n% read line by line:\n${parts.join('\n')}`;
      }
    }
  }
  return { text: rows.join('\n'), raw, ms: performance.now() - t0 };
}

async function runTurn(card: Card, idx: number) {
  const turn = card.turns[idx];
  turn.a = ''; turn.error = ''; turn.stats = ''; turn.needsAssistant = false;
  card.ctrl = new AbortController();
  const { signal } = card.ctrl;
  try {
    const stopIfAborted = () => { if (signal.aborted) throw new DOMException('stopped', 'AbortError'); };
    // the reader: small and quick (or the assistant itself, if chosen)
    const needReader = async () => {
      if (usesSmallReader()) {
        if (!reader.ready) { turn.status = 'loading'; renderCard(card); await loadReader(); }
      } else if (!engine.ready) { turn.status = 'loading'; renderCard(card); await loadAssistant(); }
      stopIfAborted();
    };
    // the assistant (MiniCPM): large, so it is only downloaded once the user agrees
    const needAssistant = async () => {
      if (!engine.ready) {
        if (!settings.assistantOk && !card.explain && !(await engine.cachedBytes().catch(() => 0))) throw new NeedsAssistant();
        turn.status = 'loading'; renderCard(card); await loadAssistant();
      }
      stopIfAborted();
    };
    const unread = card.kind === 'latex' ? card.latex === undefined : card.read === undefined;
    if (idx === 0 && unread) {
      await needReader();
      turn.status = 'reading'; renderCard(card);
      const r = await readCard(card, signal);
      if (!r) { turn.status = 'stopped'; return; }
      const tex = normalizeRead(r.text);
      if (!tex) throw new Error('No math found in the selection.');
      if (card.kind === 'latex') { card.latex = tex; turn.a = r.raw; } else card.read = tex;
      card.readMs = r.ms; card.readBy = currentReader().short;
    }
    const src = card.kind === 'latex' ? card.latex : card.read;
    if (card.calc === undefined && src) card.calc = await calculate(src);
    const readStats = card.readMs ? `read ${(card.readMs / 1000).toFixed(1)} s${card.readBy ? ` (${card.readBy})` : ''} · ` : '';
    if (card.kind === 'latex' && idx === 0) {
      turn.status = 'done';
      turn.stats = readStats.replace(/ · $/, '');
      return;
    }
    // the calculator solved it: its working is the answer; the AI explanation is only on request
    if (card.kind === 'solve' && idx === 0 && solved(card.calc) && !card.explain) {
      turn.status = 'done';
      turn.stats = `${readStats}solved by the calculator`;
      return;
    }
    await needAssistant();
    turn.status = 'queued'; renderCard(card);
    const msgs = buildMessages(card, idx);
    let pending = 0;
    const res = await engine.run(msgs, {
      // explaining calculator facts: greedy, so the model copies them instead of drifting
      temperature: (card.kind === 'latex' && idx === 0) || (idx === 0 && (explainPrompt(card.calc) || card.calc?.steps?.length)) ? 0 : settings.solveTemp,
      maxTokens: card.kind === 'latex' && idx === 0 ? 512 : settings.maxTokens,
      signal,
      onText: (_d, full) => {
        turn.status = 'running';
        turn.a = full;
        if (!pending) pending = requestAnimationFrame(() => { pending = 0; renderCard(card); });
      },
    });
    cancelAnimationFrame(pending);
    turn.a = res.text;
    turn.status = res.aborted ? 'stopped' : 'done';
    const tps = res.tokens && res.ms > res.ttftMs ? (res.tokens / ((res.ms - res.ttftMs) / 1000)).toFixed(0) : '–';
    turn.stats = `${idx === 0 ? readStats : ''}${res.tokens} tokens · ${(res.ms / 1000).toFixed(1)} s · ${tps} tok/s · ${engine.backend === 'webgpu' ? 'GPU' : 'CPU'}`;
    turn.check = idx === 0 && card.kind === 'solve' && !res.aborted ? await checkAnswer(card, res.text) : undefined;
  } catch (e) {
    if (e instanceof NeedsAssistant) { turn.status = 'done'; turn.needsAssistant = true; }
    else if (e instanceof DOMException && e.name === 'AbortError') turn.status = 'stopped';
    else { turn.status = 'error'; turn.error = e instanceof Error ? e.message : String(e); }
  } finally {
    card.ctrl = undefined;
    renderCard(card);
    persistCards();
  }
}

const rendered = new WeakMap<HTMLElement, string>();
/** Set innerHTML only if it differs from what was last rendered. Returns whether it changed. */
function patch(el: HTMLElement, html: string): boolean {
  if (rendered.get(el) === html) return false;
  rendered.set(el, html);
  el.innerHTML = html;
  return true;
}

function mountCard(card: Card, top = false) {
  const el = h(`<article class="card" data-id="${card.id}"><header class="card-head"></header><div class="card-body"></div><div class="card-foot"></div></article>`);
  card.el = el;
  if (top) cardsEl.prepend(el); else cardsEl.append(el);
  renderCard(card);
  // a new result goes on top: bring it into view
  if (top) cardsEl.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

function assistantPrompt(card: Card, i: number): string {
  const why = card.kind === 'solve' && i === 0
    ? `The calculator can't solve this one${card.calc?.type === 'none' && card.calc.reason ? ` (${escapeHtml(card.calc.reason.toLowerCase())})` : ''}. The AI assistant can try.`
    : 'Answering questions needs the AI assistant.';
  return `<div class="needs-assistant"><p>${why} It runs on your device and is downloaded once (${assistantGB()} GB).</p>
    <button class="btn sm primary act-allow-assistant" data-turn="${i}">${icon('sparkles', 14)} Download and continue</button></div>`;
}

function statusBadge(t: Turn): string {
  switch (t.status) {
    case 'loading': return `<span class="badge busy">Loading model…</span>`;
    case 'reading': return `<span class="badge busy">Reading handwriting…</span>`;
    case 'queued': return `<span class="badge busy">Thinking…</span>`;
    case 'running': return `<span class="badge busy">Writing…</span>`;
    case 'stopped': return `<span class="badge">Stopped</span>`;
    case 'error': return `<span class="badge err">Error</span>`;
    default: return '';
  }
}

function checkBadge(card: Card, check: Turn['check']): string {
  if (check === 'match' && !solved(card.calc)) return `<div class="check ok">${icon('check', 14)} Checked by the calculator: differentiating the answer gives back the integrand</div>`;
  if (check === 'match') return `<div class="check ok">${icon('check', 14)} Matches the calculator</div>`;
  if (check === 'mismatch' && !solved(card.calc)) return `<div class="check bad"><span>⚠ Wrong: the calculator differentiated this answer and did not get the integrand back.</span></div>`;
  if (check === 'mismatch') return `<div class="check bad"><span>⚠ This differs from the calculator (${renderTex(finalTex(card.calc) ?? '', false)}): the AI made a mistake somewhere.</span></div>`;
  if (card.kind === 'solve' && card.calc?.type === 'none') return `<div class="check none"><span>Not checked by the calculator${card.calc.reason ? ` (${escapeHtml(card.calc.reason.toLowerCase())})` : ''}: verify the steps yourself.</span></div>`;
  return '';
}

function renderAnswer(text: string, streaming: boolean, kind: Kind, finalExtra = '', ai = false): string {
  const st = splitSteps(text);
  if (!st.steps.length && !st.answer) return `<div class="md">${renderMarkdown(text, streaming)}</div>${finalExtra}`;
  let html = st.intro ? `<div class="md intro">${renderMarkdown(st.intro, streaming && !st.steps.length)}</div>` : '';
  html += `<ol class="steps">`;
  st.steps.forEach((s, i) => {
    const last = i === st.steps.length - 1 && !st.answer;
    const live = streaming && last;
    const m = /^Step\s*(\d+)\s*[:.\-–]?\s*(.*)$/i.exec(s.title);
    const num = m ? m[1] : String(i + 1);
    const title = m ? (m[2] || `Step ${num}`) : s.title;
    html += `<li class="step${live ? ' live' : ''}"><details ${live || !streaming ? 'open' : ''}>
      <summary><span class="step-num">${escapeHtml(num)}</span><span class="step-title">${renderMarkdown(title).replace(/^<p>|<\/p>\s*$/g, '')}</span>${icon('chevron', 14)}</summary>
      <div class="md">${renderMarkdown(s.body, live)}</div></details></li>`;
  });
  html += `</ol>`;
  if (st.answer) {
    html += `<div class="final${ai ? ' ai' : ''}"><div class="final-label">${ai ? 'AI’s answer' : 'Final answer'}</div><div class="md">${renderMarkdown(st.answer.body, streaming)}</div>${finalExtra}</div>`;
  } else html += finalExtra;
  return html;
}

function renderLatexCard(card: Card, t: Turn): string {
  const streaming = t.status === 'running';
  const src = card.latex ?? normalizeRead(t.a);
  if (!src && streaming) return `<div class="latex-preview muted">…</div>`;
  if (!src) return '';
  return `
    <div class="latex-preview">${renderLines(src, true)}</div>
    ${calcLine(card)}
    <div class="latex-src">
      <textarea spellcheck="false" rows="${Math.min(8, Math.max(1, src.split('\n').reduce((n, l) => n + Math.ceil((l.length || 1) / 44), 0)))}" ${streaming ? 'readonly' : ''}>${escapeHtml(src)}</textarea>
      <div class="latex-actions">
        <div class="seg" role="group" aria-label="Copy format">
          <button data-fmt="raw" class="on" title="Plain LaTeX">TeX</button><button data-fmt="inline" title="Inline: $…$">$…$</button><button data-fmt="display" title="Display: $$…$$">$$…$$</button>
        </div>
        <button class="btn primary copy-latex">${icon('copy', 15)}<span>Copy</span></button>
      </div>
    </div>
    ${streaming ? '' : `<div class="card-actions"><button class="text-btn act-solve-latex">${icon('sparkles', 14)} Solve this</button><button class="text-btn act-raw" title="Model output before cleanup">${icon('code', 14)} Raw output</button></div>
    <pre class="raw" hidden>${escapeHtml(t.a)}</pre>`}`;
}

function renderCard(card: Card) {
  const el = card.el; if (!el) return;
  const first = card.turns[0];
  const running = card.turns.some((t) => ['loading', 'reading', 'queued', 'running'].includes(t.status));
  const title = card.kind === 'ask' ? escapeHtml(first.q ?? '') : KIND_LABEL[card.kind];
  // keep the user's open/closed state of step details across re-renders
  const openState = [...el.querySelectorAll('details')].map((d) => d.open);
  const fmt = el.querySelector<HTMLButtonElement>('.seg .on')?.dataset.fmt;
  let body = '';
  if (card.read !== undefined) body += renderRead(card, running);
  card.turns.forEach((t, i) => {
    if (i > 0) body += `<div class="followup-q">${icon('ask', 14)}<span>${escapeHtml(t.q ?? '')}</span></div>`;
    if (t.status === 'error') body += `<div class="error">${escapeHtml(t.error ?? 'Something went wrong')}</div>`;
    else if (t.needsAssistant) body += assistantPrompt(card, i);
    else if (i === 0 && card.kind === 'solve' && solved(card.calc)) body += renderCalcSolution(card, t);
    else if (!t.a && (t.status === 'loading' || t.status === 'reading' || t.status === 'queued')) body += `<div class="skeleton"><i></i><i></i><i></i></div>`;
    else if (card.kind === 'latex' && i === 0) body += renderLatexCard(card, t);
    // a stopped answer can end inside a formula: hide that like during streaming
    else if (t.a) body += renderAnswer(t.a, t.status === 'running' || t.status === 'stopped', card.kind, checkBadge(card, t.check));
    if (t.stats) body += `<div class="stats">${t.stats}</div>`;
  });
  const last = card.turns[card.turns.length - 1];
  el.className = `card kind-${card.kind}${running ? ' running' : ''}`;
  const [head, bodyEl, foot] = el.children as unknown as HTMLElement[];
  // Only touch parts whose HTML changed: replacing the header on every streamed
  // token would swallow clicks on Stop (the button is swapped mid-click).
  patch(head, `
      <button class="thumb" title="Show on canvas"><img src="${card.img}" alt="Input handwriting"/></button>
      <div class="card-meta">
        <div class="card-kind">${title}</div>
        <div class="card-sub">${new Date(card.created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} ${statusBadge(last)}</div>
      </div>
      <div class="card-tools">
        ${running ? `<button class="icon-btn sm act-stop" title="Stop">${icon('stop', 16)}</button>` : ''}
        <button class="icon-btn sm act-locate" title="Show on canvas">${icon('locate', 16)}</button>
        ${card.kind !== 'latex' && !running ? `<button class="icon-btn sm act-copy" title="Copy answer as Markdown">${icon('copy', 16)}</button>` : ''}
        <button class="icon-btn sm act-remove" title="Remove">${icon('x', 16)}</button>
      </div>`);
  const bodyChanged = patch(bodyEl, body);
  patch(foot, `
    ${!running && card.kind !== 'latex' && last.status !== 'error' ? `
      <form class="followup"><input placeholder="Ask a follow-up… e.g. “why step 2?”" autocomplete="off"/><button title="Send">${icon('send', 15)}</button></form>` : ''}
    ${!running && last.status === 'error' ? `<div class="card-actions"><button class="text-btn act-retry">Retry</button></div>` : ''}`);
  if (!bodyChanged) return;
  const ds = el.querySelectorAll('details');
  if (openState.length) ds.forEach((d, i) => { if (i < openState.length) d.open = openState[i]; });
  if (fmt) el.querySelectorAll<HTMLButtonElement>('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.fmt === fmt));
}

/** The calculator's working as Markdown (for copying and as context for follow-up questions). */
function calcSolutionMd(card: Card): string {
  const steps = card.calc?.steps ?? [];
  return `${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n**Final answer:** $$${finalTex(card.calc) ?? ''}$$`;
}

/** Solve card the calculator solved: its steps and final answer, then the optional AI explanation. */
function renderCalcSolution(card: Card, t: Turn): string {
  const steps = card.calc?.steps ?? [];
  let html = `<div class="calc-solution" data-source="calculator">
    <div class="sol-label">${icon('calc', 13)} Worked out by the calculator <span class="muted">· exact, in your browser</span></div>`;
  if (steps.length) {
    html += `<ol class="steps calc-steps">${steps.map((s, i) => `<li class="step"><div class="calc-step"><span class="step-num">${i + 1}</span><div class="md">${renderMarkdown(s)}</div></div></li>`).join('')}</ol>`;
  }
  html += `<div class="final" data-source="calculator"><div class="final-label">Final answer</div><div class="final-tex">${renderLines((finalTex(card.calc) ?? '').replace(/,\\quad /g, '\n'), true)}</div></div></div>`;
  const busy = ['loading', 'queued', 'running'].includes(t.status);
  if (t.a || busy) {
    const body = t.a ? renderAnswer(t.a, t.status === 'running' || t.status === 'stopped', card.kind, checkBadge(card, t.check), true) : `<div class="skeleton"><i></i><i></i><i></i></div>`;
    html += `<details class="ai-explain" open><summary>${icon('sparkles', 14)} Explanation in words <span class="muted">· AI, may contain mistakes</span>${icon('chevron', 14)}</summary>${body}</details>`;
  } else if (t.status === 'done' || t.status === 'stopped') {
    html += `<div class="card-actions"><button class="text-btn act-explain" title="Let the AI explain the calculator's working in words">${icon('sparkles', 14)} Explain in words (AI${engine.ready ? '' : ` · ${assistantGB()} GB download if not stored yet`})</button></div>`;
  }
  return html;
}

/** "Read as" line: what the model read from the handwriting, correctable by the user. */
function renderRead(card: Card, running: boolean): string {
  if (card.editingRead) {
    return `<div class="read editing"><div class="read-label">Read as</div>
      <textarea class="read-src" spellcheck="false" rows="${Math.max(2, (card.read ?? '').split('\n').length)}">${escapeHtml(card.read ?? '')}</textarea>
      <div class="read-preview">${renderLines(card.read ?? '', true)}</div>
      <div class="read-actions"><button class="text-btn act-read-cancel">Cancel</button><button class="btn sm primary act-read-apply">${card.kind === 'ask' ? 'Ask again' : 'Solve again'}</button></div></div>`;
  }
  return `<div class="read"><div class="read-label">Read as</div><div class="read-tex">${renderLines(card.read ?? '', false)}</div>
    ${running ? '' : `<button class="text-btn act-read-edit" title="Fix what was read and solve again">Fix</button>`}</div>${card.kind === 'solve' && solved(card.calc) ? '' : calcLine(card)}`;
}

/** Exact result from the calculator (not the model). */
function calcLine(card: Card): string {
  const t = calcTex(card.calc);
  if (!t) return '';
  return `<div class="calc" title="Computed exactly in your browser (Compute Engine), not by the language model"><span class="read-label">${icon('calc', 13)} Calculator</span><span class="calc-tex">${renderTex(t, false)}</span></div>`;
}

function latexForCopy(card: Card, el: HTMLElement): string {
  const lines = (el.querySelector('textarea')?.value ?? card.latex ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const fmt = el.querySelector<HTMLButtonElement>('.seg .on')?.dataset.fmt ?? 'raw';
  if (fmt === 'inline') return lines.map((l) => `$${l}$`).join('\n');
  // several lines become one valid formula
  const src = lines.length > 1 ? `\\begin{gathered}\n${lines.join(' \\\\\n')}\n\\end{gathered}` : (lines[0] ?? '');
  return fmt === 'display' ? `$$\n${src}\n$$` : src;
}

async function copyText(s: string, btn?: HTMLElement) {
  try {
    await navigator.clipboard.writeText(s);
  } catch {
    const ta = document.createElement('textarea'); ta.value = s; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove();
  }
  if (btn) {
    const old = btn.innerHTML;
    btn.innerHTML = `${icon('check', 15)}<span>Copied</span>`; btn.classList.add('ok');
    setTimeout(() => { btn.innerHTML = old; btn.classList.remove('ok'); }, 1300);
  } else toast('Copied');
}

cardsEl.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;
  const el = target.closest<HTMLElement>('.card'); if (!el) return;
  const card = cards.find((c) => c.id === el.dataset.id); if (!card) return;
  const b = target.closest<HTMLButtonElement>('button'); if (!b) return;
  if (b.classList.contains('thumb') || b.classList.contains('act-locate')) { board.focus(card.rect); if (matchMedia('(max-width: 760px)').matches) openPanel(false); }
  else if (b.classList.contains('act-stop')) card.ctrl?.abort();
  else if (b.classList.contains('act-remove')) { card.ctrl?.abort(); cards = cards.filter((c) => c !== card); el.remove(); updateCount(); persistCards(); }
  else if (b.classList.contains('act-copy')) copyText(card.turns.map((t, i) => (i ? `**Q: ${t.q}**\n\n` : '') + (i === 0 && card.kind === 'solve' && solved(card.calc) ? calcSolutionMd(card) + (t.a ? `\n\n---\n\n${t.a}` : '') : t.a)).join('\n\n---\n\n'));
  else if (b.classList.contains('act-explain')) { card.explain = true; void runTurn(card, 0); }
  else if (b.classList.contains('act-allow-assistant')) { settings.assistantOk = true; saveSettings(); void runTurn(card, +(b.dataset.turn ?? 0)); }
  else if (b.dataset.fmt) { el.querySelectorAll('.seg button').forEach((x) => x.classList.toggle('on', x === b)); }
  else if (b.classList.contains('copy-latex')) copyText(latexForCopy(card, el), b);
  else if (b.classList.contains('act-raw')) { const p = el.querySelector<HTMLElement>('.raw'); if (p) p.hidden = !p.hidden; }
  else if (b.classList.contains('act-retry')) void runTurn(card, card.turns.length - 1);
  else if (b.classList.contains('act-read-edit')) { card.editingRead = true; renderCard(card); el.querySelector<HTMLTextAreaElement>('.read-src')?.focus(); }
  else if (b.classList.contains('act-read-cancel')) { card.editingRead = false; renderCard(card); }
  else if (b.classList.contains('act-read-apply')) {
    const tex = el.querySelector<HTMLTextAreaElement>('.read-src')!.value.trim();
    if (!tex) return;
    card.read = tex; card.readMs = undefined; card.editingRead = false; card.calc = undefined; card.explain = false;
    card.turns = [{ q: card.turns[0].q, a: '', status: 'queued' }];
    void runTurn(card, 0);
  }
  else if (b.classList.contains('act-solve-latex')) {
    const tex = (el.querySelector('textarea')?.value ?? card.latex ?? '').trim();
    // solve from the (possibly corrected) LaTeX: skips reading the image again
    const c: Card = { id: Math.random().toString(36).slice(2), kind: 'solve', created: Date.now(), img: card.img, rect: card.rect, prompt: '', read: tex || undefined, turns: [{ a: '', status: 'queued' }] };
    cards.unshift(c); mountCard(c, true); updateCount();
    void runTurn(c, 0);
  }
});

const calcTimers = new Map<string, number>();
cardsEl.addEventListener('input', (e) => {
  const ta = e.target as HTMLTextAreaElement;
  if (ta.tagName !== 'TEXTAREA') return;
  const el = ta.closest<HTMLElement>('.card')!;
  const card = cards.find((c) => c.id === el.dataset.id); if (!card) return;
  if (ta.classList.contains('read-src')) { el.querySelector('.read-preview')!.innerHTML = renderLines(ta.value, true); return; }
  card.latex = ta.value;
  el.querySelector('.latex-preview')!.innerHTML = renderLines(ta.value, true);
  persistCards();
  // recompute the calculator line once typing pauses
  clearTimeout(calcTimers.get(card.id));
  calcTimers.set(card.id, window.setTimeout(async () => {
    const tex = card.latex ?? '';
    const r = await calculate(tex);
    if (card.latex !== tex) return;
    card.calc = r;
    const old = el.querySelector('.calc');
    const html = calcLine(card);
    if (old) { if (html) old.outerHTML = html; else old.remove(); }
    else if (html) el.querySelector('.latex-preview')!.insertAdjacentHTML('afterend', html);
  }, 400));
});

cardsEl.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const el = form.closest<HTMLElement>('.card')!;
  const card = cards.find((c) => c.id === el.dataset.id); if (!card) return;
  const q = form.querySelector('input')!.value.trim(); if (!q) return;
  card.turns.push({ q, a: '', status: 'queued' });
  renderCard(card);
  void runTurn(card, card.turns.length - 1);
});

function openPanel(open: boolean) {
  document.body.classList.toggle('panel-open', open);
  localStorage.setItem('quickmath.panel', open ? '1' : '0');
  positionSelBar(board.selection.size ? board.rectToScreen(board.selectionBounds()!) : null);
}
$('#btn-panel').addEventListener('click', () => openPanel(!document.body.classList.contains('panel-open')));
$('#btn-clear-results').addEventListener('click', () => {
  if (!cards.length || !confirm('Remove all results?')) return;
  cards.forEach((c) => c.ctrl?.abort()); cards = []; cardsEl.innerHTML = ''; updateCount(); persistCards();
});

cards.forEach((c) => mountCard(c));
updateCount();
// on phones the panel covers the canvas, so it only opens when a new result arrives
openPanel(window.innerWidth > 760 && localStorage.getItem('quickmath.panel') !== '0');

// ====================================================================== model status
const chip = $('#model-chip');
function renderChip() {
  const r = currentReader();
  const small = usesSmallReader();
  // the chip shows the reader; the assistant shows up while it loads or once it is in memory
  const st = small ? reader : engine;
  const name = small ? r.short : `MiniCPM-OCR ${currentModel().id.toUpperCase()}`;
  const size = small ? `${r.sizeMB} MB` : `${assistantGB()} GB`;
  let html = '';
  if (st.state === 'idle') {
    chip.className = 'model-chip idle';
    html = `<span class="dot"></span><span>Reader not loaded</span><button class="btn sm primary" id="btn-load" title="${escapeHtml(name)}">Load (${size})</button>`;
  } else if (st.state === 'loading') {
    chip.className = 'model-chip loading';
    html = `<span class="spinner"></span><span>${escapeHtml(st.progressLabel || 'Loading…')}</span><span class="bar"><i style="width:${(st.progress * 100).toFixed(1)}%"></i></span>`;
  } else if (st.state === 'ready') {
    chip.className = 'model-chip ready';
    html = `<span class="dot"></span><span title="Reads your handwriting">${escapeHtml(name)}</span>`;
    if (!small) html += `<span class="pill${engine.backend === 'cpu' ? ' warn' : ''}" title="${engine.backend === 'webgpu' ? 'Running on your GPU through WebGPU' : escapeHtml(engine.backendNote) + ': running on the CPU, reading images is slow. See README for enabling WebGPU.'}">${engine.backend === 'webgpu' ? 'WebGPU' : 'CPU · slow'}</span>`;
  } else {
    chip.className = 'model-chip error';
    html = `<span class="dot"></span><span title="${escapeHtml(st.error)}">Reader failed to load</span><button class="btn sm" id="btn-load">Retry</button>`;
  }
  if (small && engine.state === 'loading') html += `<span class="chip-sep"></span><span class="spinner"></span><span class="muted">AI assistant ${Math.round(engine.progress * 100)}%</span>`;
  else if (small && engine.ready) html += `<span class="pill" title="The AI assistant (MiniCPM-OCR) is loaded for questions and explanations">+ AI</span>`;
  chip.innerHTML = html;
}
engine.subscribe(renderChip);
reader.subscribe(renderChip);
renderChip();
chip.addEventListener('click', (e) => { if ((e.target as HTMLElement).closest('#btn-load')) void loadModel().catch(() => {}); });

async function loadReader() {
  const r = currentReader();
  await reader.load(r, settings.readerBase ? settings.readerBase.replace(/\/?$/, '/') + r.id + '/' : '');
}
async function loadAssistant() {
  await engine.load(currentModel(), settings.baseUrl);
}
/** Load what reading needs (the chip's Load button, auto-load). */
async function loadModel() {
  if (usesSmallReader()) await loadReader(); else await loadAssistant();
  if (!settings.autoLoad) { settings.autoLoad = true; saveSettings(); }
}
if (settings.autoLoad) void loadModel().catch(() => {});

// ====================================================================== settings dialog
const dlgSettings = $<HTMLDialogElement>('#dlg-settings');
function openSettings() {
  dlgSettings.innerHTML = `
    <h2>Settings</h2>
    <form method="dialog" class="settings">
      <label>Handwriting reader
        <select name="reader">${READERS.map((r) => `<option value="${r.id}" ${r.id === settings.reader ? 'selected' : ''}>${r.label}</option>`).join('')}</select>
      </label>
      <label>Reader location <span class="muted">(folder with s2t104/ and s2t/; empty: download from Hugging Face)</span>
        <input name="readerBase" placeholder="https://huggingface.co/wei2hu0/…" value="${escapeHtml(settings.readerBase)}"/>
      </label>
      <label>AI assistant for questions and explanations (MiniCPM-OCR, downloaded when first needed)
        <select name="modelId">${MODELS.map((m) => `<option value="${m.id}" ${m.id === settings.modelId ? 'selected' : ''}>${m.label}</option>`).join('')}</select>
      </label>
      <label>Assistant location (URL folder with the .gguf files)
        <input name="baseUrl" value="${escapeHtml(settings.baseUrl)}"/>
      </label>
      <label>Appearance
        <select name="theme">${(['system', 'light', 'dark'] as const).map((t) => `<option value="${t}" ${t === settings.theme ? 'selected' : ''}>${{ system: 'Same as the system', light: 'Light', dark: 'Dark' }[t]}</option>`).join('')}</select>
      </label>
      <label class="row"><input type="checkbox" name="scribbleErase" ${settings.scribbleErase ? 'checked' : ''}/> Scribble over writing to erase it</label>
      <label class="row"><input type="checkbox" name="lassoSelect" ${settings.lassoSelect ? 'checked' : ''}/> Circle writing with the pen to select it</label>
      <div class="storage-row"><span>Downloaded model files are kept in browser storage, so later visits start fast and work offline. <b id="cache-size">…</b></span>
        <button type="button" class="btn sm" id="btn-clear-cache">Delete</button></div>
      <label>Connection server for shared boards <span class="muted">(empty: the public PeerJS server)</span>
        <input name="signal" placeholder="https://your-server:9000/path" value="${escapeHtml(settings.signal)}"/>
      </label>
      <label class="row"><input type="checkbox" name="autoLoad" ${settings.autoLoad ? 'checked' : ''}/> Load the reader when the page opens</label>
      <label>Creativity of solutions <span class="muted" id="temp-val">${settings.solveTemp.toFixed(1)}</span>
        <input type="range" name="solveTemp" min="0" max="1" step="0.1" value="${settings.solveTemp}"/>
      </label>
      <label>Max answer length (tokens)
        <input type="number" name="maxTokens" min="128" max="6000" step="128" value="${settings.maxTokens}"/>
      </label>
      <p class="muted">Everything runs on your device. The reader uses ONNX Runtime (WebAssembly); the assistant uses llama.cpp (wllama) on ${engine.backend === 'webgpu' || ('gpu' in navigator) ? 'WebGPU' : 'the CPU'}. The screen2tex readers are licensed CC BY-NC-SA 4.0 (non-commercial use).</p>
      <div class="dlg-actions"><button value="cancel" class="btn">Cancel</button><button value="ok" class="btn primary">Save</button></div>
    </form>`;
  const range = dlgSettings.querySelector<HTMLInputElement>('[name=solveTemp]')!;
  range.oninput = () => { dlgSettings.querySelector('#temp-val')!.textContent = (+range.value).toFixed(1); };
  const sizeEl = dlgSettings.querySelector<HTMLElement>('#cache-size')!;
  const showSize = () => Promise.all([engine.cachedBytes().catch(() => 0), reader.cachedBytes()])
    .then(([a, b]) => { sizeEl.textContent = a + b ? `${((a + b) / 1e9).toFixed(2)} GB stored.` : 'Nothing stored.'; });
  showSize();
  dlgSettings.querySelector<HTMLButtonElement>('#btn-clear-cache')!.onclick = async () => {
    if (!confirm('Delete the downloaded model files from this browser? They will be downloaded again on next use.')) return;
    sizeEl.textContent = 'Deleting…';
    await Promise.all([engine.clearCache(), reader.clearCache()]);
    settings.autoLoad = false; saveSettings();
    dlgSettings.querySelector<HTMLInputElement>('[name=autoLoad]')!.checked = false;
    showSize();
  };
  dlgSettings.showModal();
  dlgSettings.onclose = () => {
    if (dlgSettings.returnValue !== 'ok') return;
    const f = new FormData(dlgSettings.querySelector('form')!);
    const prevModel = settings.modelId, prevBase = settings.baseUrl;
    settings.modelId = String(f.get('modelId'));
    settings.baseUrl = String(f.get('baseUrl') || ASSISTANT_URL);
    settings.autoLoad = f.get('autoLoad') === 'on';
    settings.solveTemp = +String(f.get('solveTemp'));
    settings.maxTokens = Math.max(128, +String(f.get('maxTokens')) || 2048);
    settings.signal = String(f.get('signal') ?? '').trim();
    const prevReader = settings.reader + '|' + settings.readerBase;
    settings.reader = String(f.get('reader') || 's2t104');
    settings.readerBase = String(f.get('readerBase') ?? '').trim();
    settings.scribbleErase = f.get('scribbleErase') === 'on';
    board.scribbleErase = settings.scribbleErase;
    settings.lassoSelect = f.get('lassoSelect') === 'on';
    board.lassoSelect = settings.lassoSelect;
    const th = String(f.get('theme'));
    settings.theme = th === 'light' || th === 'dark' ? th : 'system';
    applyTheme();
    if (reader.state !== 'idle' && prevReader !== settings.reader + '|' + settings.readerBase && usesSmallReader()) void loadReader().catch(() => {});
    saveSettings();
    renderChip();
    if (engine.state !== 'idle' && engine.state !== 'loading' && (prevModel !== settings.modelId || prevBase !== settings.baseUrl)) {
      engine.state = 'idle'; engine.modelId = '';
      void loadModel().catch(() => {});
    }
  };
}
$('#btn-settings').addEventListener('click', openSettings);
$('#btn-help').addEventListener('click', () => $<HTMLDialogElement>('#dlg-help').showModal());

// ====================================================================== working together
const collab = new Collab(board, { server: () => settings.signal, onChange: renderShare, notify: (m) => toast(m, 3000) });
const dlgShare = $<HTMLDialogElement>('#dlg-share');
const initials = (n: string) => escapeHtml(n.trim().split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?');

function renderShare() {
  const people = [...collab.people.values()];
  const btn = $('#btn-share');
  btn.className = `share-btn ${collab.state}`;
  btn.innerHTML = collab.active || collab.state === 'disconnected'
    ? `<span class="avatars">${people.slice(0, 4).map((p) => `<span class="avatar" style="--c:${p.color}" title="${escapeHtml(p.name)}${p.id === collab.me.id ? ' (you)' : ''}">${initials(p.name)}</span>`).join('')}${people.length > 4 ? `<span class="avatar more">+${people.length - 4}</span>` : ''}</span><span class="share-label">${collab.state === 'disconnected' ? 'Disconnected' : collab.state === 'hosting' ? 'Sharing' : 'Shared'}</span>`
    : `${icon('users', 17)}<span class="share-label">${collab.state === 'connecting' ? 'Connecting…' : 'Share'}</span>`;
  if (dlgShare.open) fillShareDialog();
}

function fillShareDialog() {
  const people = [...collab.people.values()];
  const list = `<ul class="people">${people.map((p) => `<li><span class="avatar" style="--c:${p.color}">${initials(p.name)}</span>${escapeHtml(p.name)}${p.id === collab.me.id ? ' <span class="muted">(you)</span>' : p.id === collab.room ? ' <span class="muted">(host)</span>' : ''}</li>`).join('')}</ul>`;
  const nameRow = `<label>Your name <input id="share-name" maxlength="32" value="${escapeHtml(collab.me.name)}"/></label>`;
  let body = '';
  if (collab.state === 'off' || collab.state === 'connecting') {
    body = `<p>Draw on this board together with others. They join with a link and see your drawing live; everyone can draw, erase and move strokes. Each person solves with their own model.</p>
      ${nameRow}
      ${collab.error ? `<p class="error">${escapeHtml(collab.error)}</p>` : ''}
      <p class="muted">Drawings go directly between the browsers (WebRTC). A connection server (${settings.signal ? escapeHtml(settings.signal) : 'the public PeerJS server'}) only introduces them; it sees the room code and network addresses. You can change it in Settings.</p>
      <div class="dlg-actions"><button value="cancel" class="btn">Close</button><button type="button" class="btn primary" id="share-start" ${collab.state === 'connecting' ? 'disabled' : ''}>${collab.state === 'connecting' ? 'Connecting…' : 'Start sharing'}</button></div>`;
  } else if (collab.state === 'hosting') {
    body = `<p>Send this link to the people you want to work with:</p>
      <div class="share-link"><input id="share-link" readonly value="${escapeHtml(collab.link)}"/><button type="button" class="btn primary" id="share-copy">${icon('copy', 15)}<span>Copy</span></button></div>
      ${nameRow}<h3>On this board</h3>${list}
      <p class="muted">The session stays open while this tab is open. Anyone with the link can join and change the board.</p>
      <div class="dlg-actions"><button type="button" class="btn danger" id="share-stop">Stop sharing</button><button value="cancel" class="btn primary">Done</button></div>`;
  } else {
    body = `${collab.state === 'disconnected' ? '<p class="error">The connection to the shared board was lost. Your changes since then are only here.</p>' : '<p>You are on a shared board. When you leave, your own board comes back.</p>'}
      ${nameRow}<h3>On this board</h3>${list}
      <div class="dlg-actions">${collab.state === 'disconnected' ? '<button type="button" class="btn" id="share-rejoin">Rejoin</button>' : ''}<button type="button" class="btn danger" id="share-leave">Leave</button><button value="cancel" class="btn primary">Done</button></div>`;
  }
  dlgShare.innerHTML = `<h2>${icon('users', 18)} Work together</h2><form method="dialog" class="settings">${body}</form>`;
  const nameIn = dlgShare.querySelector<HTMLInputElement>('#share-name');
  if (nameIn) nameIn.onchange = () => collab.setName(nameIn.value);
  const on = (id: string, f: () => void) => { const b = dlgShare.querySelector<HTMLButtonElement>(id); if (b) b.onclick = f; };
  on('#share-start', () => { if (nameIn) collab.setName(nameIn.value); void collab.host(); });
  on('#share-copy', () => copyText(collab.link, dlgShare.querySelector<HTMLButtonElement>('#share-copy')!));
  on('#share-stop', () => { collab.leave(); dlgShare.close(); });
  on('#share-leave', () => { collab.leave(); history.replaceState(null, '', location.pathname); dlgShare.close(); });
  on('#share-rejoin', () => { const code = collab.room; void collab.join(code); });
}
$('#btn-share').addEventListener('click', () => { fillShareDialog(); dlgShare.showModal(); });
renderShare();

// other people's pointers, kept in place while the view moves
const cursorsEl = $('#cursors');
(function drawCursors() {
  const html: string[] = [];
  for (const p of collab.people.values()) {
    if (p.id === collab.me.id || !p.cursor) continue;
    const s = board.worldToScreen(p.cursor.x, p.cursor.y);
    html.push(`<div class="cursor" style="--c:${p.color};transform:translate(${s.x.toFixed(1)}px,${s.y.toFixed(1)}px)"><svg width="16" height="16" viewBox="0 0 16 16"><path d="M1 1l5 14 2-6 6-2z" fill="var(--c)" stroke="#fff" stroke-width="1.2"/></svg><span>${escapeHtml(p.name)}</span></div>`);
  }
  const next = html.join('');
  if (cursorsEl.dataset.html !== next) { cursorsEl.innerHTML = next; cursorsEl.dataset.html = next; }
  requestAnimationFrame(drawCursors);
})();

// opened from a share link: ask before swapping the board
const roomParam = new URLSearchParams(location.search).get('room');
if (roomParam) {
  dlgShare.innerHTML = `<h2>${icon('users', 18)} Join a shared board?</h2><form method="dialog" class="settings">
    <p>Someone invited you to draw together. While you're on their board, your own board is kept and comes back when you leave.</p>
    <label>Your name <input id="join-name" maxlength="32" value="${escapeHtml(collab.me.name)}"/></label>
    <div class="dlg-actions"><button value="cancel" class="btn">Not now</button><button value="join" class="btn primary">Join</button></div></form>`;
  dlgShare.onclose = () => {
    dlgShare.onclose = null;
    if (dlgShare.returnValue === 'join') {
      collab.setName(dlgShare.querySelector<HTMLInputElement>('#join-name')!.value);
      void collab.join(roomParam);
    } else history.replaceState(null, '', location.pathname);
  };
  dlgShare.showModal();
}

// ====================================================================== keyboard
window.addEventListener('keydown', (e) => {
  if (isTyping(e) || document.querySelector('dialog[open]')) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) board.redo(); else board.undo(); return; }
  if (mod && k === 'y') { e.preventDefault(); board.redo(); return; }
  if (mod && k === 'a') { e.preventDefault(); setTool('select'); board.selectAll(); return; }
  if (mod) return;
  const hasSel = board.selection.size > 0;
  if (hasSel && k === 's') { e.preventDefault(); void runOnSelection('solve'); return; }
  if (hasSel && k === 'l') { e.preventDefault(); void runOnSelection('latex'); return; }
  if (hasSel && k === 'q') { e.preventDefault(); showAsk(); return; }
  if ((k === 'delete' || k === 'backspace') && hasSel) { e.preventDefault(); board.deleteSelection(); return; }
  if (k === 'escape') { board.clearSelection(); hideAsk(); return; }
  const tools: Record<string, Tool> = { v: 'select', p: 'pen', b: 'pen', h: 'highlighter', e: 'eraser' };
  if (tools[k]) { setTool(tools[k]); return; }
  if (k === '0') board.resetZoom();
  if (k === '?') $<HTMLDialogElement>('#dlg-help').showModal();
});

// ====================================================================== copy, cut, paste
// Strokes go to the system clipboard as tagged JSON, so they paste into another tab or window too.
const CLIP_TAG = 'quickmath-strokes:';
const editingText = () => {
  const t = document.activeElement as HTMLElement | null;
  return !!document.querySelector('dialog[open]') || (!!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable));
};
function copySelection(e: ClipboardEvent): boolean {
  const ss = board.selectedStrokes();
  if (editingText() || !ss.length || !e.clipboardData) return false;
  e.preventDefault();
  e.clipboardData.setData('text/plain', CLIP_TAG + JSON.stringify(ss.map(({ kind, color, size, points, pressure }) => ({ kind, color, size, points, pressure }))));
  return true;
}
/** Strokes from clipboard text, or null if it isn't ours. Checked field by field: the text can come from anywhere. */
function parseClip(text: string): Stroke[] | null {
  if (!text.startsWith(CLIP_TAG)) return null;
  try {
    const raw: unknown = JSON.parse(text.slice(CLIP_TAG.length));
    if (!Array.isArray(raw)) return null;
    const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
    const out: Stroke[] = [];
    for (const r of raw.slice(0, 20000)) {
      if (!r || typeof r !== 'object') continue;
      const { kind, color, size, points, pressure } = r as Record<string, unknown>;
      if ((kind !== 'pen' && kind !== 'highlighter') || typeof color !== 'string' || color.length > 40 || !num(size) || !Array.isArray(points)) continue;
      const pts = points.filter((p): p is number[] => Array.isArray(p) && num(p[0]) && num(p[1])).slice(0, 50000)
        .map((p) => [p[0], p[1], num(p[2]) ? p[2] : 0.5] as [number, number, number]);
      if (pts.length) out.push({ id: '', kind, color, size: Math.min(Math.max(size as number, 0.1), 200), points: pts, pressure: pressure === true });
    }
    return out.length ? out : null;
  } catch { return null; }
}
document.addEventListener('copy', (e) => { copySelection(e); });
document.addEventListener('cut', (e) => { if (copySelection(e)) board.deleteSelection(); });
document.addEventListener('paste', (e) => {
  if (editingText()) return;
  const strokes = parseClip(e.clipboardData?.getData('text/plain') ?? '');
  if (!strokes) return;
  e.preventDefault();
  setTool('select');
  board.pasteStrokes(strokes);
});

// expose for debugging / automated tests
Object.assign(window, { quickmath: { board, engine, settings, runOnSelection, startCard, collab } });
