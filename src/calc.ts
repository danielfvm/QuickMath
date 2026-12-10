// Client for the calculator worker. The engine (~1.6 MB gzipped) loads on first use;
// a computation that runs too long is cut off by restarting the worker.

export interface Val { exact: string; approx: string | null; n: number | null }
export type CalcResult = (
  | { type: 'value'; input: string; value: Val; parts: { tex: string; approx: string }[] }
  | { type: 'solve'; variable: string; solutions: Val[] }
  | { type: 'expression'; input: string; result: string }
  // multi-line work: definitions like f(x,y) = …, then lines asked ("f_y = ?") or given ("f_x = …", checked)
  | { type: 'derived'; items: DerivedItem[] }
  | { type: 'none'; reason?: string }
) & {
  steps?: string[];   // the calculator's own working, one Markdown step each (math in $…$)
};
export interface DerivedItem {
  lhs: string; result: string; status: 'asked' | 'given-ok' | 'given-wrong';
  def?: string;       // the definition it comes from, e.g. "f(x,y) = \\frac{x^2}{1+y^2}"
  given?: string;     // what was written on the right side (given lines)
  facts?: string[];   // derivation facts (rule used, pieces, result) for the model to explain
}
export type CalcRequest =
  | { id: number; op: 'calc'; tex: string }
  | { id: number; op: 'answer'; tex: string }
  | { id: number; op: 'compare'; tex: string; expected: string[] }
  | { id: number; op: 'antiderivative'; tex: string; integral: string };

const TIMEOUT_MS = 6000;
let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, (r: unknown) => void>();

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./calc.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (e: MessageEvent<{ id: number; result: unknown }>) => {
      pending.get(e.data.id)?.(e.data.result);
      pending.delete(e.data.id);
    };
  }
  return worker;
}

function ask<T>(req: { op: CalcRequest['op']; tex: string; expected?: string[]; integral?: string }, fallback: T): Promise<T> {
  const id = ++seq;
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => {
      // stuck computation: restart the worker, fail every request in flight
      worker?.terminate(); worker = null;
      for (const [, r] of pending) r(fallback);
      pending.clear();
    }, TIMEOUT_MS);
    pending.set(id, (r) => { clearTimeout(timer); resolve(r as T); });
    getWorker().postMessage({ ...req, id });
  });
}

export const calculate = (tex: string) => ask<CalcResult>({ op: 'calc', tex }, { type: 'none', reason: 'Took too long' });
export const answerValue = (tex: string) => ask<number | null>({ op: 'answer', tex }, null);
/** Is the model's answer `tex` equivalent to one of the expected expressions? null: can't tell. */
export const compareAnswer = (tex: string, expected: string[]) => ask<boolean | null>({ op: 'compare', tex, expected }, null);

/** Does differentiating the answer `tex` give back the integrand of the indefinite `integral`? null: can't tell. */
export const checkAntiderivative = (tex: string, integral: string) => ask<boolean | null>({ op: 'antiderivative', tex, integral }, null);
/** Expressions the final answer should be equivalent to (symbolic results). */
export function expectedExprs(c: CalcResult | undefined): string[] {
  if (c?.type === 'derived') return c.items.filter((i) => i.status === 'asked').map((i) => i.result);
  if (c?.type === 'expression') return [c.result];
  return [];
}

/** Numbers the model's final answer must match (one of). */
export function expectedValues(c: CalcResult | undefined): number[] {
  if (!c) return [];
  if (c.type === 'value') return c.value.n === null ? [] : [c.value.n];
  if (c.type === 'solve') return c.solutions.map((s) => s.n).filter((n): n is number => n !== null);
  return [];
}

/** Text for the prompt: exact values the model should use instead of computing them itself. */
export function calcHint(c: CalcResult | undefined): string {
  if (!c) return '';
  if (c.type === 'value') {
    const vals = c.parts.map((p) => `$${p.tex} \\approx ${p.approx}$`);
    const res = c.value.approx ? `$${c.input} = ${c.value.exact} \\approx ${c.value.approx}$` : `$${c.input} = ${c.value.exact}$`;
    return `Calculator values (exact, use these numbers): ${[...vals, `result ${res}`].join(', ')}.`;
  }
  if (c.type === 'solve') {
    return `A calculator found: ${c.solutions.map((s) => `$${c.variable} = ${s.exact}${s.approx ? ` \\approx ${s.approx}` : ''}$`).join(', ')}. Show the steps that lead there.`;
  }
  if (c.type === 'expression') return `A calculator gives: $$${c.input} = ${c.result}$$ Show the steps that lead there.`;
  if (c.type === 'derived') {
    const asked = c.items.filter((i) => i.status === 'asked').map((i) => `$${i.lhs} = ${i.result}$`);
    const ok = c.items.filter((i) => i.status === 'given-ok').map((i) => `$${i.lhs}$`);
    const bad = c.items.filter((i) => i.status === 'given-wrong').map((i) => `$${i.lhs}$ is actually $${i.result}$`);
    const out: string[] = [];
    if (asked.length) out.push(`A calculator computed: ${asked.join(', ')}. Show the steps that lead there.`);
    if (ok.length) out.push(`The given ${ok.join(', ')} ${ok.length > 1 ? 'are' : 'is'} correct.`);
    if (bad.length) out.push(`Careful: the given ${bad.join('; ')}. Point out this mistake.`);
    return out.join(' ');
  }
  return '';
}

/**
 * When the calculator worked out what is asked ("f_y = ?"), ask the model only to explain
 * the derivation from the calculator's facts: on its own the small model gets e.g. the
 * quotient rule wrong, but it narrates given facts reliably.
 */
export function explainPrompt(c: CalcResult | undefined, question?: string): string | null {
  if (c?.type !== 'derived') return null;
  const asked = c.items.filter((i) => i.status === 'asked');
  if (!asked.length) return null;
  const defs = [...new Set(asked.map((i) => i.def).filter(Boolean))];
  const facts = asked.flatMap((i) => i.facts ?? [`$${i.lhs} = ${i.result}$`]);
  for (const i of c.items) {
    if (i.status === 'given-ok') facts.push(`the given $${i.lhs} = ${i.given}$ is correct`);
    if (i.status === 'given-wrong') facts.push(`the given $${i.lhs} = ${i.given}$ is wrong, the correct one is $${i.lhs} = ${i.result}$ (point out this mistake)`);
  }
  const what = asked.map((i) => `$${i.lhs}$`).join(' and ');
  return `${question ? `Question: ${question}\n\n` : ''}Explain step by step how to find ${what} for\n\n${defs.map((d) => `$$${d}$$`).join('\n')}\n\n` +
    `Use LaTeX for math. Use these facts from a calculator (they are all correct):\n${facts.map((f) => `- ${f}`).join('\n')}`;
}

/** "= 124/3 ≈ 41.33" style LaTeX for showing the result. */
export function calcTex(c: CalcResult | undefined): string | null {
  if (!c) return null;
  if (c.type === 'value') return `= ${c.value.exact}${c.value.approx ? ` \\approx ${c.value.approx}` : ''}`;
  if (c.type === 'solve') return c.solutions.map((s) => `${c.variable} = ${s.exact}${s.approx ? ` \\approx ${s.approx}` : ''}`).join(',\\quad ');
  if (c.type === 'expression') return `= ${c.result}`;
  if (c.type === 'derived') return c.items.map((i) => `${i.lhs} = ${i.result}${i.status === 'given-ok' ? '\\;\\checkmark' : i.status === 'given-wrong' ? '\\;\\textcolor{#d9480f}{(\\text{not what was written})}' : ''}`).join(',\\quad ');
  return null;
}

/** The calculator's final answer as LaTeX: only what was asked, not the checked given lines. */
export function finalTex(c: CalcResult | undefined): string | null {
  if (c?.type === 'value') return `${c.input} = ${c.value.exact}${c.value.approx ? ` \\approx ${c.value.approx}` : ''}`;
  if (c?.type === 'expression') return `${c.input} = ${c.result}`;
  if (c?.type === 'derived') {
    const asked = c.items.filter((i) => i.status === 'asked');
    if (asked.length) return asked.map((i) => `${i.lhs} = ${i.result}`).join(',\\quad ');
  }
  return calcTex(c);
}

/** Does the calculator have a result to present as the answer? */
export const solved = (c: CalcResult | undefined) => !!c && c.type !== 'none';

/** Does `x` match one of the expected values, allowing for the model rounding? */
export function matches(x: number, expected: number[]): boolean {
  return expected.some((e) => Math.abs(x - e) <= Math.max(Math.abs(e) * 2e-3, 0.0051));
}
