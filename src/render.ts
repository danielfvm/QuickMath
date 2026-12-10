// Markdown + KaTeX rendering that tolerates half-streamed output, step splitting, LaTeX tidying.
import katex from 'katex';
import { marked } from 'marked';

marked.setOptions({ gfm: true, breaks: false });

const MATH_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$((?:\\\$|[^$\n])+?)\$/g;
const OPENERS = /\$\$|\\\[|\\\(|\$/g;

export function renderTex(tex: string, display: boolean): string {
  return katex.renderToString(tex.trim(), { displayMode: display, throwOnError: false, strict: 'ignore', output: 'htmlAndMathml' });
}

/**
 * Markdown with $…$, $$…$$, \(…\), \[…\] math. While streaming, an unclosed math
 * delimiter at the end is hidden behind a small "writing" marker instead of flashing raw TeX.
 */
export function renderMarkdown(md: string, streaming = false): string {
  const math: string[] = [];
  let src = md;
  const cut = streaming ? cutUnclosedMath(src) : src;
  const pending = cut.length < src.length;
  src = cut.replace(MATH_RE, (_m, dd, br, pa, d) => {
    const display = dd !== undefined || br !== undefined;
    const tex = dd ?? br ?? pa ?? d;
    math.push(renderTex(tex, display));
    return display ? `\n\nQMMATH${math.length - 1}QM\n\n` : `QMMATH${math.length - 1}QM`;
  });
  src = wrapBareTex(src, math);
  let html = marked.parse(src, { async: false }) as string;
  html = html.replace(/<p>\s*QMMATH(\d+)QM\s*<\/p>/g, (_m, i) => `<div class="math-display">${math[+i]}</div>`)
    .replace(/QMMATH(\d+)QM/g, (_m, i) => math[+i]);
  if (pending) html += '<span class="pending-math">∑…</span>';
  return html;
}

/**
 * The model sometimes writes LaTeX without $ delimiters ("Answer: \int_{1}^{5} x^{2} d x =").
 * Find such runs and render them. A run starts at a \command or a ^{ / _{ group and ends at
 * an ordinary word (2+ letters outside braces), a newline or a placeholder; it is only
 * rendered if KaTeX parses it.
 */
function wrapBareTex(src: string, math: string[]): string {
  const lines = src.split('\n');
  let inCode = false;
  for (let li = 0; li < lines.length; li++) {
    if (/^\s*```/.test(lines[li])) { inCode = !inCode; continue; }
    if (inCode || !/\\[a-zA-Z]{2,}|[A-Za-z0-9)}][\^_]\{/.test(lines[li])) continue;
    lines[li] = wrapLine(lines[li], math);
  }
  return lines.join('\n');
}

const TEX_TOKEN = /\\[a-zA-Z]+|\\[,;:!{}|]|\s+|[A-Za-z]+|[0-9.]+|[{}^_=+\-*/()[\]|,<>!']/y;

function wrapLine(line: string, math: string[]): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    // candidate start: a TeX command, or a char directly followed by ^{ / _{
    const rest = line.slice(i);
    const m = /\\[a-zA-Z]{2,}|[A-Za-z0-9)][\^_]\{/.exec(rest);
    if (!m) { out += rest; break; }
    let start = i + m.index;
    // include a single variable/number right before the start ("x^{2}", "3\cdot")
    const before = /(?:^|[\s(=+\-])([A-Za-z0-9]{1})$/.exec(line.slice(i, start));
    if (before && line[start] === '\\') start -= 1;
    out += line.slice(i, start);
    let j = start, depth = 0, lastGood = start;
    TEX_TOKEN.lastIndex = j;
    for (let t = TEX_TOKEN.exec(line); t && t.index === j; t = TEX_TOKEN.exec(line)) {
      const tok = t[0];
      if (/^[A-Za-z]{2,}$/.test(tok) && depth === 0 && !/^d[a-z]$/.test(tok)) break; // a word ends the formula (except dx, dt…)
      if (tok === '{') depth++;
      if (tok === '}') { if (depth === 0) break; depth--; }
      j += tok.length;
      TEX_TOKEN.lastIndex = j;
      if (depth === 0 && !/^\s+$/.test(tok)) lastGood = j;
    }
    let tex = line.slice(start, lastGood);
    let end = lastGood;
    const trail = /[.,]+$/.exec(tex); // sentence punctuation stays text
    if (trail) { tex = tex.slice(0, -trail[0].length); end -= trail[0].length; }
    if (tex.length < 2 || end <= start) { out += line.slice(start, start + 1); i = start + 1; continue; }
    try {
      math.push(katex.renderToString(tex, { throwOnError: true, strict: 'ignore', output: 'htmlAndMathml' }));
      out += `QMMATH${math.length - 1}QM`;
    } catch {
      out += tex;
    }
    i = end;
  }
  return out;
}

function cutUnclosedMath(s: string): string {
  // find the last opener without a matching closer
  let i = 0;
  const re = new RegExp(MATH_RE.source, 'g');
  let lastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) lastEnd = m.index + m[0].length;
  const tail = s.slice(lastEnd);
  const o = new RegExp(OPENERS.source, 'g');
  const om = o.exec(tail);
  if (!om) return s;
  i = lastEnd + om.index;
  return s.slice(0, i);
}

export interface Section { title: string; body: string; isAnswer: boolean }
export interface Structured { intro: string; steps: Section[]; answer: Section | null }

/** Split model output into intro / "## Step" sections / final answer. */
export function splitSteps(md: string): Structured {
  const lines = md.split('\n');
  const out: Structured = { intro: '', steps: [], answer: null };
  let cur: Section | null = null;
  const intro: string[] = [];
  for (const line of lines) {
    const h = /^\s{0,3}#{1,4}\s+(.+?)\s*#*\s*$/.exec(line) ?? /^\s*\*\*(Step\s+\d+[^*]*|Final Answer[^*]*)\*\*\s*$/i.exec(line);
    // "**Step 2:** Divide both sides by 3." → a step titled by the rest of the line
    const inl = !h && /^\s*\*\*(Step\s+\d+)\s*[:.]?\s*\*\*\s*[:.]?\s*(.+)$/i.exec(line);
    if (inl) {
      cur = { title: `${inl[1]}: ${inl[2].trim()}`, body: '', isAnswer: false };
      out.steps.push(cur);
      continue;
    }
    if (h) {
      const title = h[1].replace(/:\s*$/, '');
      cur = { title, body: '', isAnswer: /^(final answer|answer|result)\b/i.test(title) };
      if (cur.isAnswer) out.answer = cur; else out.steps.push(cur);
      continue;
    }
    // "Final Answer: …" as a plain line
    const fa = /^\s*\**\s*Final Answer\s*:?\s*\**\s*:?\s*(.*)$/i.exec(line);
    if (fa) {
      cur = { title: 'Final Answer', body: fa[1] ? fa[1] + '\n' : '', isAnswer: true };
      out.answer = cur;
      continue;
    }
    if (cur) cur.body += line + '\n'; else intro.push(line);
  }
  out.intro = intro.join('\n').trim();
  return out;
}

/** Strip wrappers the model may add around a LaTeX transcription. */
export function unwrapLatex(s: string): string {
  let t = s.trim();
  t = t.replace(/^```(?:latex|tex)?\s*/i, '').replace(/```\s*$/, '').trim();
  const pairs: [RegExp, RegExp][] = [[/^\$\$/, /\$\$$/], [/^\\\[/, /\\\]$/], [/^\\\(/, /\\\)$/], [/^\$/, /\$$/]];
  // strip a wrapping delimiter; the model sometimes opens one and never closes it
  for (const [a, b] of pairs) if (a.test(t)) { t = t.replace(a, '').replace(b, '').trim(); break; }
  t = t.replace(/^\\begin\{(equation|displaymath)\*?\}([\s\S]*)\\end\{\1\*?\}$/, '$2').trim();
  return t;
}

/**
 * Turn a transcription into one formula per line: unwraps array/aligned/gathered blocks,
 * splits on newlines and top-level \\\\, and tidies each line. Lines are joined with "\n".
 */
export function normalizeRead(raw: string): string {
  let t = unwrapLatex(raw);
  t = t.replace(/\\begin\{(array|aligned|gathered|align\*?|gather\*?|split)\}(\{[^}]*\})?/g, '\n').replace(/\\end\{(array|aligned|gathered|align\*?|gather\*?|split)\}/g, '\n');
  // split on \\ outside environments that need it (cases, matrices)
  const lines: string[] = [];
  let depth = 0, cur = '';
  for (let i = 0; i < t.length; i++) {
    if (t.startsWith('\\begin{', i)) depth++;
    if (t.startsWith('\\end{', i)) depth--;
    if (depth === 0 && t.startsWith('\\\\', i)) { lines.push(cur); cur = ''; i++; continue; }
    if (depth === 0 && t[i] === '\n') { lines.push(cur); cur = ''; continue; }
    cur += t[i];
  }
  lines.push(cur);
  // alignment & only matters inside environments like cases/matrix
  return lines.map((l) => tidyLatex((/\\begin\{/.test(l) ? l : l.replace(/&/g, ' ')).replace(/\$+/g, ''))).filter((l) => l.length > 0).join('\n');
}

/** Render a (possibly multi-line) formula: one row per line. */
export function renderLines(tex: string, display: boolean): string {
  const lines = tex.split('\n').filter(Boolean);
  if (lines.length <= 1) return renderTex(tex, display);
  return `<div class="tex-lines">${lines.map((l) => `<div>${renderTex(l, display)}</div>`).join('')}</div>`;
}

/**
 * Normalize OCR-style spaced LaTeX ("\int _ { 1 } ^ { 5 } x ^ { 2 } d x") into
 * a compact form ("\int_{1}^{5} x^{2} dx") without changing its meaning.
 */
export function tidyLatex(src: string): string {
  const toks = src.match(/\\[a-zA-Z]+\*?|\\.|\s+|./gs) ?? [];
  let out = '';
  let prev = '';
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (/^\s+$/.test(t)) {
      // keep a space only where it separates a control word from a following letter,
      // or after a closing brace/letter before a control word (readability: "x \cdot y")
      const next = toks.slice(i + 1).find((x) => !/^\s+$/.test(x)) ?? '';
      const prevIsWord = /^\\[a-zA-Z]+\*?$/.test(prev);
      if (prevIsWord && /^[a-zA-Z0-9]/.test(next)) out += ' ';
      else if (/^\\[a-zA-Z]{2,}/.test(next) && /[a-zA-Z0-9})]$/.test(prev) && !/^\\(right|end)/.test(next)) out += ' ';
      else if (/^[=+\-<>]$|^\\(cdot|times|le|ge|leq|geq|neq|approx|pm|to)$/.test(prev) && next && !/^[}^_]$/.test(next)) out += ' ';
      else if (/^[=+<>]$/.test(next) && prev && !/^[{^_]$/.test(prev)) out += ' ';
      continue;
    }
    out += t;
    prev = t;
  }
  return out.trim();
}

export function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
