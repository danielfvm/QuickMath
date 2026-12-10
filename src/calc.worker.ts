// Exact math in a worker (CortexJS Compute Engine): evaluates what the model read, so answers
// rest on real arithmetic instead of the small model's guesses, and checks its final answer.
import { ComputeEngine } from '@cortex-js/compute-engine';
import type { CalcRequest, CalcResult, DerivedItem, Val } from './calc';

// the few members used here (the library's own types are much broader)
interface Boxed {
  readonly operator: string; readonly unknowns: readonly string[]; readonly isValid: boolean;
  readonly isNumberLiteral: boolean; readonly re: number; readonly im: number; readonly json: unknown;
  N(): Boxed; evaluate(): Boxed; simplify(): Boxed; toLatex(opts?: object): string; solve(v: string): Boxed[] | null;
  subs(s: Record<string, number>): Boxed;
}
const ce = new ComputeEngine() as unknown as { parse(tex: string): Boxed; box(json: unknown): Boxed };

const SIG = 10;
const texOf = (b: Boxed) => b.toLatex({ digitGroupSeparator: '' }).replace(/\\exponentialE/g, 'e').replace(/\\imaginaryI/g, 'i')
  .replace(/\\exp\(([^()]*)\)/g, 'e^{$1}');

function approxOf(b: Boxed): number | null {
  const n = b.N();
  if (!n.isNumberLiteral) return null;
  const re = n.re, im = n.im;
  if (typeof re !== 'number' || !Number.isFinite(re) || (typeof im === 'number' && Math.abs(im) > 1e-12)) return null;
  return re;
}

const fmtNum = (x: number) => {
  if (x !== 0 && (Math.abs(x) >= 1e12 || Math.abs(x) < 1e-6)) return x.toExponential(SIG - 1).replace(/e\+?(-?\d+)$/, '\\times 10^{$1}');
  return String(Number(x.toPrecision(SIG)));
};

function value(b: Boxed): Val {
  const exact = texOf(b);
  const a = approxOf(b);
  const approx = a === null ? null : fmtNum(a);
  // a decimal "exact" result is just the approximation
  const sameAsApprox = approx !== null && /^-?[\d.]+$/.test(exact);
  return { exact: sameAsApprox ? approx! : exact, approx: sameAsApprox ? null : approx, n: a };
}

// sub-expressions worth giving the model as known values (it can't compute these itself)
const INTERESTING = new Set(['Sqrt', 'Root', 'Sin', 'Cos', 'Tan', 'Cot', 'Sec', 'Csc', 'Arcsin', 'Arccos', 'Arctan',
  'Sinh', 'Cosh', 'Tanh', 'Ln', 'Log', 'Lb', 'Lg', 'Exp', 'Factorial', 'Integrate', 'Sum', 'Product', 'Limit', 'Binomial']);

// walk the MathJSON form: in the boxed form exact radicals like √17 are already folded into numbers
type Json = unknown;
function parts(j: Json, out: Map<string, string>) {
  if (!Array.isArray(j) || out.size >= 6) return;
  const [op, ...args] = j as [string, ...Json[]];
  const isPow = op === 'Power' && (args[0] === 'ExponentialE' || !Number.isInteger(args[1]));
  if (INTERESTING.has(op) || isPow) {
    const b = ce.box(j as never);
    if (b.unknowns.length === 0) {
      const a = approxOf(b.evaluate());
      if (a !== null) out.set(texOf(b), fmtNum(a));
    }
  }
  for (const a of args) parts(a, out);
}

const clean = (tex: string) => tex.trim().replace(/(=|\\approx)\s*$/, '').trim();
function parseClean(tex: string): Boxed { return ce.parse(clean(tex)); }

/** Shortest of the evaluated and simplified forms (the simplifier sometimes makes things longer). */
function nicest(b: Boxed): Boxed {
  const ev = b.evaluate();
  let simp = ev;
  try { simp = ev.simplify(); } catch { /* keep ev */ }
  return texOf(simp).length < texOf(ev).length ? simp : ev;
}

/** Are a and b the same function? Compared at a few random points. */
function equivalent(a: Boxed, b: Boxed): boolean | null {
  const vars = [...new Set([...a.unknowns, ...b.unknowns])];
  let compared = 0;
  for (let k = 0; k < 4; k++) {
    const pt: Record<string, number> = {};
    for (const v of vars) pt[v] = Math.round((0.3 + Math.random() * 1.9) * 1000) / 1000 * (Math.random() < 0.3 ? -1 : 1);
    const x = approxOf(a.subs(pt)), y = approxOf(b.subs(pt));
    if (x === null || y === null) continue;
    compared++;
    if (Math.abs(x - y) > 1e-6 * Math.max(1, Math.abs(y))) return false;
  }
  return compared ? true : null;
}

interface Def { params: string[]; body: unknown; tex: string }

// ---------------------------------------------------------------- derivation facts
type J = unknown;
const has = (j: J, v: string): boolean => j === v || (Array.isArray(j) && j.slice(1).some((a) => has(a, v)));
const T = (j: J) => texOf(ce.box(j));
/** Bracket a LaTeX term unless it is a single symbol, number or power. */
const wrap = (t: string) => (/^-?[\w.]+(\^\{?[\w.]+\}?)?$|^\\[a-zA-Z]+\([^()]*\)$/.test(t) ? t : `(${t})`);

/** Facts for one differentiation step of `j` with respect to `v` (top-level rule + pieces). */
function stepFacts(j: J, v: string, name: (s: string) => string): string[] {
  const d = (x: J) => texOf(nicest(ce.box(['D', x, v])));
  if (!Array.isArray(j)) return j === v ? [`$${name(v)} = 1$`] : [];
  const [op, ...a] = j as [string, ...J[]];
  const OUTER: Record<string, (w: string) => string> = {
    Sin: (w) => `\\cos(${w})`, Cos: (w) => `-\\sin(${w})`, Tan: (w) => `\\sec^2(${w})`, Ln: (w) => `\\frac{1}{${w}}`,
    Exp: (w) => `e^{${w}}`, Arctan: (w) => `\\frac{1}{1+(${w})^2}`, Sinh: (w) => `\\cosh(${w})`, Cosh: (w) => `\\sinh(${w})`,
  };
  if (op === 'Divide') {
    const [u, w] = a;
    if (!has(w, v)) return [`the denominator $${T(w)}$ is a constant, so only the numerator is differentiated: $${name(T(u).length < 30 ? `(${T(u)})` : 'u')} = ${d(u)}$`];
    const du = d(u), dw = d(w);
    return [`quotient rule with $u = ${T(u)}$ and $v = ${T(w)}$`, `$${name('u')} = ${du}$ and $${name('v')} = ${dw}$`,
      `apply it: $\\frac{${name('u')}\\, v - u\\, ${name('v')}}{v^2} = \\frac{${wrap(du)} \\cdot ${wrap(T(w))} - ${wrap(T(u))} \\cdot ${wrap(dw)}}{${wrap(T(w))}^2}$`];
  }
  if (op === 'Multiply') {
    const consts = a.filter((x) => !has(x, v)), vars = a.filter((x) => has(x, v));
    const c = consts.length ? T(consts.length === 1 ? consts[0] : ['Multiply', ...consts]) : '';
    if (vars.length === 0) return [`the expression does not contain $${v}$, so its derivative is $0$`];
    if (vars.length === 1) return [c ? `the constant factor $${c}$ stays` : '', `the derivative of $${T(vars[0])}$ is $${d(vars[0])}$`].filter(Boolean);
    const u = vars[0], w = vars.length === 2 ? vars[1] : ['Multiply', ...vars.slice(1)];
    return [`product rule with $u = ${T(u)}$ and $v = ${T(w)}$${c ? ` (the constant factor $${c}$ stays)` : ''}`,
      `$${name('u')} = ${d(u)}$ and $${name('v')} = ${d(w)}$`,
      `apply it: $${c ? `${c}\\,(` : ''}${name('u')}\\, v + u\\, ${name('v')}${c ? ')' : ''} = ${c ? `${c}\\,(` : ''}${wrap(d(u))} \\cdot ${wrap(T(w))} + ${wrap(T(u))} \\cdot ${wrap(d(w))}${c ? ')' : ''}$`];
  }
  if (op === 'Add') return ['differentiate term by term: ' + a.map((x) => `$${T(x)} \\to ${d(x)}$`).join(', ')];
  if (op === 'Negate') return [`the minus sign stays: the derivative of $${T(a[0])}$ is $${d(a[0])}$`];
  if (op === 'Power' && a[0] === 'ExponentialE' && has(a[1], v)) {
    return [`chain rule: the derivative of $e^{w}$ is $e^{w}\\, ${name('w')}$ with $w = ${T(a[1])}$`, `$${name('w')} = ${d(a[1])}$`];
  }
  if (op === 'Power' && has(a[0], v) && !has(a[1], v)) {
    const n = T(a[1]);
    if (a[0] === v) return [`power rule: the derivative of $${v}^{${n}}$ is $${n}${v}^{${T(['Subtract', a[1], 1])}}$`];
    return [`chain rule with $w = ${T(a[0])}$: the derivative of $w^{${n}}$ is $${n}w^{${T(['Subtract', a[1], 1])}}\\, ${name('w')}$`, `$${name('w')} = ${d(a[0])}$`];
  }
  if (op === 'Sqrt' && has(a[0], v)) {
    return a[0] === v ? [`the derivative of $\\sqrt{${v}}$ is $\\frac{1}{2\\sqrt{${v}}}$`]
      : [`chain rule with $w = ${T(a[0])}$: the derivative of $\\sqrt{w}$ is $\\frac{${name('w')}}{2\\sqrt{w}}$`, `$${name('w')} = ${d(a[0])}$`];
  }
  if (OUTER[op] && has(a[0], v)) {
    const outer = OUTER[op];
    return a[0] === v ? [`the derivative of $${T(j)}$ is $${outer(v)}$`]
      : [`chain rule with $w = ${T(a[0])}$: the derivative is $${outer('w')}\\, ${name('w')}$`, `$${name('w')} = ${d(a[0])}$`];
  }
  return [];
}

/** Facts for a whole query: constants, each differentiation, the result. */
function derivFacts(def: Def, fname: string, vars: string[], lhs: string, result: string): string[] {
  const partial = def.params.length > 1;
  const facts: string[] = [];
  let j: J = def.body;
  vars.forEach((v, k) => {
    const others = def.params.filter((p) => p !== v);
    const name = (s: string) => (partial ? `${s}_{${v}}` : `${s}'`);
    if (k > 0) facts.push(`first $${fname}_{${vars.slice(0, k).join('')}} = ${T(j)}$, then differentiate with respect to $${v}$`);
    if (partial && others.length) facts.push(`treat $${others.join('$, $')}$ as ${others.length > 1 ? 'constants' : 'a constant'} when differentiating with respect to $${v}$`);
    facts.push(...stepFacts(j, v, name));
    j = nicest(ce.box(['D', j, v])).json;
  });
  facts.push(`result: $${lhs} = ${result}$`);
  return facts;
}

/** Value of a query's left side ("f_y", "f_{xy}", "f'", "f''(x)", "f(2,3)", "\frac{\partial f}{\partial y}") from the definitions. */
let queryInfo: { def: Def; name: string; vars: string[] } | { def: Def; name: string; subs: Record<string, number> } | null = null;

function evalQuery(lhs: string, defs: Map<string, Def>): Boxed | null {
  const s = lhs.replace(/\s+/g, '');
  queryInfo = null;
  let m = /^([a-zA-Z])_\{?([a-z]{1,3})\}?$/.exec(s);                                   // f_y, f_{xy}
  if (m && defs.has(m[1])) {
    const d = defs.get(m[1])!;
    if (![...m[2]].every((v) => d.params.includes(v))) return null;
    let j: unknown = d.body;
    for (const v of m[2]) j = ['D', j, v];
    queryInfo = { def: d, name: m[1], vars: [...m[2]] };
    return nicest(ce.box(j));
  }
  m = /^\\frac\{\\partial(?:\^\{?(\d)\}?)?([a-zA-Z])\}\{\\partial([a-z])(?:\^\{?(\d)\}?)?\}$/.exec(s);  // ∂f/∂y, ∂²f/∂x²
  if (m && defs.has(m[2]) && defs.get(m[2])!.params.includes(m[3])) {
    let j: unknown = defs.get(m[2])!.body;
    for (let k = 0; k < +(m[1] ?? 1); k++) j = ['D', j, m[3]];
    queryInfo = { def: defs.get(m[2])!, name: m[2], vars: Array(+(m[1] ?? 1)).fill(m[3]) };
    return nicest(ce.box(j));
  }
  m = /^([a-zA-Z])('+|\^\{\\prime+\})(?:\(([a-z])\))?$/.exec(s);                       // f', f''(x)
  if (m && defs.has(m[1]) && defs.get(m[1])!.params.length === 1) {
    const d = defs.get(m[1])!;
    const order = m[2].startsWith("'") ? m[2].length : (m[2].match(/prime/g) ?? []).length;
    let j: unknown = d.body;
    for (let k = 0; k < order; k++) j = ['D', j, d.params[0]];
    queryInfo = { def: d, name: m[1], vars: Array(order).fill(d.params[0]) };
    return nicest(ce.box(j));
  }
  m = /^([a-zA-Z])\((.+)\)$/.exec(s);                                                    // f(2,3)
  if (m && defs.has(m[1])) {
    const d = defs.get(m[1])!;
    const args = m[2].split(',').map((a) => ce.parse(a));
    if (args.length !== d.params.length || args.some((a) => !a.isValid)) return null;
    const sub: Record<string, number> = {};
    for (let k = 0; k < args.length; k++) { const v = approxOf(args[k]); if (v === null) return null; sub[d.params[k]] = v; }
    queryInfo = { def: d, name: m[1], subs: sub };
    return nicest(ce.box(d.body).subs(sub));
  }
  return null;
}

/** Several lines: collect definitions, then compute asked lines ("… = ?") and check given ones. */
function calcLines(lines: string[]): CalcResult | null {
  const defs = new Map<string, Def>();
  const items: DerivedItem[] = [];
  for (const line of lines) {
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const lhs = line.slice(0, eq).trim(), rhs = line.slice(eq + 1).trim();
    const def = /^([a-zA-Z])\s*\(\s*([a-z](?:\s*,\s*[a-z])*)\s*\)$/.exec(lhs);
    const asked = rhs === '' || /^\??$|^\\?\?$|^\\text\{\?\}$/.test(rhs);
    if (def && !asked) {
      const body = ce.parse(rhs);
      if (body.isValid) defs.set(def[1], { params: def[2].split(',').map((p) => p.trim()), body: body.json, tex: line });
      continue;
    }
    const val = evalQuery(lhs, defs);
    if (!val) continue;
    const info = queryInfo as typeof queryInfo;
    if (asked) {
      const result = texOf(val);
      let facts: string[] | undefined;
      if (info && 'vars' in info) {
        try { facts = derivFacts(info.def, info.name, info.vars, lhs, result); } catch { facts = undefined; }
      } else if (info) {
        facts = [`substitute ${Object.entries(info.subs).map(([k, v]) => `$${k} = ${v}$`).join(', ')} into $${info.def.tex}$`, `result: $${lhs} = ${result}$`];
      }
      items.push({ lhs, result, status: 'asked', def: info?.def.tex, facts });
      continue;
    }
    const given = ce.parse(rhs);
    if (!given.isValid) continue;
    const same = equivalent(given, val);
    // a correct given line is shown as written (the engine's form is often clumsier)
    if (same !== null) items.push({ lhs, result: same ? rhs : texOf(val), status: same ? 'given-ok' : 'given-wrong', given: rhs });
  }
  return items.length ? { type: 'derived', items } : null;
}

/**
 * Lines that give values and ask for one: "a = √30", "b = √20", "a + b = c", "c =". Known values
 * are put into each line; a line left with one unknown is solved for it, until nothing changes.
 * Used when something is asked (or several values follow), so a line-by-line worked solution of
 * one equation ("3x+5=20", "3x=15") is still treated as that equation.
 */
function calcVariables(lines: string[]): CalcResult | null {
  const known = new Map<string, J>();
  const order: string[] = [];
  const steps: string[] = [];
  let asked: string | null = null;
  const eqs: { L: J; R: J; tex: string; done: boolean }[] = [];
  for (const line of lines) {
    const k = line.indexOf('=');
    if (k < 0) continue;
    const lhs = line.slice(0, k).trim(), rhs = line.slice(k + 1).trim();
    if (rhs === '' || /^\??$|^\\?\?$|^\\text\{\?\}$/.test(rhs)) {
      const q = ce.parse(lhs);
      if (q.isValid && typeof q.json === 'string') asked = q.json;
      continue;
    }
    const L = ce.parse(lhs), R = ce.parse(rhs);
    if (!L.isValid || !R.isValid) return null;
    eqs.push({ L: L.json, R: R.json, tex: line, done: false });
  }
  if (!eqs.length) return null;
  const subst = (j: J) => { let r = j; for (const [k, v] of known) r = replaceSym(r, k, v); return r; };
  for (let progress = true; progress;) {
    progress = false;
    for (const e of eqs) {
      if (e.done) continue;
      const g = ce.box(['Subtract', subst(e.L), subst(e.R)]);
      const u = g.unknowns;
      if (u.length === 0) { e.done = true; continue; }
      if (u.length !== 1) continue;
      const v = u[0];
      let val: Boxed | null = null, how = '';
      // "c = a + b" or "a + b = c": the value is the other side
      for (const [side, other] of [[e.L, e.R], [e.R, e.L]] as [J, J][]) {
        if (side === v) { val = nicest(ce.box(subst(other))); how = has(other, v) ? '' : texOf(ce.box(other)); break; }
      }
      if (!val) {
        const sols = ce.box(['Equal', subst(e.L), subst(e.R)]).solve(v);
        if (!sols || sols.length !== 1) continue;
        val = nicest(sols[0]); how = `solve:${e.tex}`;
      }
      if (has(val.json, v) || approxOf(val) === null && val.unknowns.length) continue;
      known.set(v, val.json); order.push(v); e.done = true; progress = true;
      const vtex = texOf(val), a = approxOf(val);
      const approx = a !== null && !/^-?\d+(\.\d+)?$/.test(vtex) ? ` \\approx ${fmtNum(a)}` : '';
      if (how.startsWith('solve:')) {
        const used = [...known.keys()].filter((k) => k !== v && (has(e.L, k) || has(e.R, k)));
        steps.push(`${used.length ? `Put ${used.map((k) => `$${k} = ${texOf(ce.box(known.get(k)!))}$`).join(', ')} into` : 'Solve'} $${how.slice(6)}$${used.length ? ' and solve' : ''}: $${v} = ${vtex}${approx}$`);
      } else steps.push(`$${v} = ${how && how !== vtex ? `${how} = ` : ''}${vtex}${approx}$`);
    }
  }
  const target = asked ?? (order.length >= 2 ? order[order.length - 1] : null);
  if (!target || !known.has(target)) return null;
  const val = ce.box(known.get(target)!);
  return { type: 'value', input: target, value: value(val), parts: [], steps };
}

// ---------------------------------------------------------------- the calculator's own working
const replaceSym = (j: J, v: string, by: J): J => (j === v ? by : Array.isArray(j) ? [j[0], ...j.slice(1).map((a) => replaceSym(a, v, by))] : j);
const exact = (j: J) => ce.box(j).evaluate();
const num = (j: J) => approxOf(ce.box(j));
const tx = (j: J) => texOf(ce.box(j));

// ---------------------------------------------------------------- antiderivatives
const jeq = (a: J, b: J) => JSON.stringify(a) === JSON.stringify(b);
const replaceNode = (j: J, node: J, by: J): J => (jeq(j, node) ? by : Array.isArray(j) ? [j[0], ...j.slice(1).map((a) => replaceNode(a, node, by))] : j);
const unsolved = (b: Boxed) => JSON.stringify(b.json).includes('Integrate');

/** The parts of ∫ f dv as parsed: integrand, variable, limits (null when indefinite). */
function integralParts(j: J): { body: J; v: string; lim: [J, J] | null } | null {
  if (!Array.isArray(j) || j[0] !== 'Integrate') return null;
  let body: J = j[1];
  let v: string | null = null;
  if (Array.isArray(body) && body[0] === 'Function') {
    if (typeof body[2] === 'string') v = body[2];
    body = Array.isArray(body[1]) && body[1][0] === 'Block' ? body[1][1] : body[1];
  }
  const L = j[2];
  if (Array.isArray(L) && L[0] === 'Limits') {
    if (typeof L[1] === 'string') v = L[1];
    const def = L.length >= 4 && L[2] !== 'Nothing' && L[3] !== 'Nothing';
    return v ? { body, v, lim: def ? [L[2], L[3]] : null } : null;
  }
  if (typeof L === 'string') v = L;
  return v ? { body, v, lim: null } : null;
}

/** Is F an antiderivative of f in v? Differentiated and compared at sample points. */
function isAntiderivative(F: Boxed, f: J, v: string): boolean | null {
  const dF = ce.box(['D', F.json, v]).evaluate();
  if (JSON.stringify(dF.json).includes('"D"')) return null;
  return equivalent(dF, ce.box(f));
}

/** Roots of something linear in v, like √v, ∛v, √(2v+1): the candidates for u-substitution. */
function rootTerms(j: J, v: string, out: { node: J; k: number; inner: J }[] = []) {
  if (!Array.isArray(j)) return out;
  let k = 0, inner: J = null;
  if (j[0] === 'Sqrt') { k = 2; inner = j[1]; }
  else if (j[0] === 'Root' && typeof j[2] === 'number' && Number.isInteger(j[2]) && j[2] > 1) { k = j[2]; inner = j[1]; }
  if (k && has(inner, v) && !out.some((o) => jeq(o.node, j))) out.push({ node: j, k, inner });
  for (const a of j.slice(1)) rootTerms(a, v, out);
  return out;
}

/** An antiderivative of f in v, with the working: directly, or by substituting u for a root. */
function antiderivative(f: J, v: string): { F: Boxed; steps: string[] } | null {
  const direct = ce.box(['Integrate', f, v]).evaluate();
  if (!unsolved(direct)) return { F: direct, steps: [`Find an antiderivative of $${tx(f)}$: $F(${v}) = ${texOf(direct)}$`] };
  const u = ['u', 't', 'w', 's'].find((x) => !has(f, x));
  if (!u) return null;
  for (const { node, k, inner } of rootTerms(f, v)) {
    // inner = a·v + b
    const g0 = num(replaceSym(inner, v, 0)), g1 = num(replaceSym(inner, v, 1)), g2 = num(replaceSym(inner, v, 2));
    if (g0 === null || g1 === null || g2 === null || Math.abs(g2 - 2 * g1 + g0) > 1e-9) continue;
    const a = exact(['Subtract', replaceSym(inner, v, 1), replaceSym(inner, v, 0)]).json, b = exact(replaceSym(inner, v, 0)).json;
    if (Math.abs(g1 - g0) < 1e-12) continue;
    const vOfU = nicest(ce.box(['Divide', ['Subtract', ['Power', u, k], b], a])).json; // v = (u^k − b)/a
    const dv = nicest(ce.box(['Divide', ['Multiply', k, ['Power', u, k - 1]], a])).json; // dv = k·u^(k−1)/a du
    const g = nicest(ce.box(['Multiply', replaceSym(replaceNode(f, node, u), v, vOfU), dv]));
    if (has(g.json, v)) continue;
    const G = ce.box(['Integrate', g.json, u]).evaluate();
    if (unsolved(G)) continue;
    const F = nicest(ce.box(replaceSym(G.json, u, node)));
    if (isAntiderivative(F, f, v) !== true) continue;
    return {
      F,
      steps: [
        `Substitute $${u} = ${tx(node)}$: then $${v} = ${tx(vOfU)}$ and $d${v} = ${tx(dv)}\\,d${u}$`,
        `The integral becomes $\\int ${texOf(g)}\\,d${u} = ${texOf(G)}$`,
        `Substitute back $${u} = ${tx(node)}$: $F(${v}) = ${texOf(F)}$`,
      ],
    };
  }
  return null;
}

/** ∫ f dv without limits: an antiderivative + C, with the working. */
function indefinite(j: J, input: string): CalcResult | null {
  const p = integralParts(j);
  if (!p || p.lim) return null;
  const r = antiderivative(p.body, p.v);
  if (!r) return null;
  const steps = r.steps.slice();
  steps.push(`Check: differentiating $F(${p.v})$ gives back $${tx(p.body)}$ ✓`);
  return { type: 'expression', input, result: `${texOf(r.F)} + C`, steps };
}

/** ∫_a^b f dx: antiderivative, then F(b) − F(a). Null when there is no closed form. */
function integralSteps(j: J, input: string, result: Val): string[] | null {
  const p = integralParts(j);
  if (!p?.lim) return null;
  const { v } = p, [a, b] = p.lim;
  const anti = antiderivative(p.body, v);
  if (!anti) return null;
  const F = anti.F;
  const Fb = exact(replaceSym(F.json, v, b)), Fa = exact(replaceSym(F.json, v, a));
  const at = (x: J) => `F(${tx(x)})`;
  return [
    ...anti.steps,
    `Evaluate it at the limits: $${at(b)} = ${texOf(Fb)}$ and $${at(a)} = ${texOf(Fa)}$`,
    `Subtract: $${input} = ${at(b)} - ${at(a)} = ${texOf(Fb)} - ${/^-/.test(texOf(Fa)) ? `(${texOf(Fa)})` : texOf(Fa)} = ${result.exact}$${result.approx ? ` $\\approx ${result.approx}$` : ''}`,
  ];
}

/** Linear and quadratic equations in one unknown, worked by hand. Null for anything else. */
function equationSteps(e: Boxed, v: string, sols: Val[]): string[] | null {
  const [, L, R] = e.json as [string, J, J];
  const g = ['Subtract', L, R];
  const at = (t: number) => exact(replaceSym(g, v, t));
  const g0 = at(0), g1 = at(1), gm = at(-1);
  if ([g0, g1, gm].some((x) => approxOf(x) === null)) return null;
  const c = g0.json;
  const b = exact(['Divide', ['Subtract', g1.json, gm.json], 2]).json;
  const a = exact(['Subtract', ['Divide', ['Add', g1.json, gm.json], 2], c]).json;
  // must really be a polynomial of degree ≤ 2
  for (const t of [2, 3, -2.5]) {
    const want = num(['Add', ['Multiply', a, t * t], ['Multiply', b, t], c]), got = approxOf(at(t));
    if (want === null || got === null || Math.abs(want - got) > 1e-9 * Math.max(1, Math.abs(got))) return null;
  }
  const an = num(a)!, bn = num(b)!;
  const list = sols.map((s) => `$${v} = ${s.exact}$${s.approx ? ` ($\\approx ${s.approx}$)` : ''}`).join(' and ');
  if (Math.abs(an) < 1e-12) {
    if (Math.abs(bn) < 1e-12) return null;
    const rhs = tx(['Negate', c]);
    const lhs = tx(['Multiply', b, v]);
    const steps = [`Collect the $${v}$ terms on one side and the numbers on the other: $${lhs} = ${rhs}$`];
    if (Math.abs(bn - 1) > 1e-12) steps.push(Math.abs(bn + 1) < 1e-12 ? `Multiply both sides by $-1$: ${list}` : `Divide both sides by $${tx(b)}$: ${list}`);
    return steps;
  }
  const poly = texOf(exact(['Add', ['Multiply', a, ['Power', v, 2]], ['Multiply', b, v], c]));
  const D = exact(['Subtract', ['Power', b, 2], ['Multiply', 4, a, c]]);
  const p = (j: J) => { const t = tx(j); return /^-/.test(t) ? `(${t})` : t; };
  const Dn = approxOf(D) ?? 0;
  return [
    `Bring everything to one side: $${poly} = 0$, so $a = ${tx(a)}$, $b = ${tx(b)}$, $c = ${tx(c)}$`,
    `Discriminant: $D = b^2 - 4ac = ${p(b)}^2 - 4 \\cdot ${p(a)} \\cdot ${p(c)} = ${texOf(D)}$`,
    Dn < 0 ? `$D < 0$: no real solutions${sols.length ? `; the complex ones are ${list}` : ''}`
      : `Quadratic formula: $${v} = \\frac{-b \\pm \\sqrt{D}}{2a} = \\frac{${tx(['Negate', b])} \\pm \\sqrt{${texOf(D)}}}{${tx(['Multiply', 2, a])}}$, so ${list}`,
  ];
}

/** Steps for a multi-line result (derivatives, values of defined functions, checked lines). */
function derivedSteps(items: DerivedItem[]): string[] {
  const out: string[] = [];
  for (const i of items) {
    if (i.status === 'asked') {
      const f = (i.facts ?? []).filter((x) => !x.startsWith('result:'));
      out.push(...f.map((x) => x[0].toUpperCase() + x.slice(1)), `So $${i.lhs} = ${i.result}$`);
    } else if (i.status === 'given-ok') out.push(`Check the given line: $${i.lhs} = ${i.given}$ is correct ✓`);
    else out.push(`Check the given line: $${i.lhs} = ${i.given}$ is **not** right, it should be $${i.lhs} = ${i.result}$`);
  }
  return out;
}

function calc(full: string): CalcResult {
  const r = calcInner(full);
  // worked steps written under a problem: the calculator solved the first line, explain that one
  const tex = r.type === 'solve' || (r.type === 'value' && !r.steps) ? full.split('\n').map((l) => l.trim()).filter(Boolean)[0] ?? full : full;
  try {
    if (r.type === 'derived') r.steps = derivedSteps(r.items);
    else if (r.type === 'value' && !r.steps) {
      const e = parseClean(tex);
      r.steps = integralSteps(e.json, r.input, r.value)
        ?? [...r.parts.map((p) => `$${p.tex} \\approx ${p.approx}$`), `$${r.input} = ${r.value.exact}$${r.value.approx ? ` $\\approx ${r.value.approx}$` : ''}`];
    } else if (r.type === 'solve') {
      const e = parseClean(tex);
      r.steps = equationSteps(e, r.variable, r.solutions) ?? undefined;
    }
  } catch { /* steps are optional */ }
  return r;
}

function calcInner(tex: string): CalcResult {
  const lines = tex.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length > 1 || /\?\s*$/.test(lines[0] ?? '')) {
    const r = calcLines(lines) ?? calcVariables(lines);
    if (r) return r;
    if (lines.length > 1) return calcInner(lines[0]); // worked steps: the first line is the problem
  }
  const e = parseClean(tex);
  if (!e.isValid) return { type: 'none', reason: 'Could not parse the expression' };
  if (e.operator === 'Equal') {
    const u = e.unknowns;
    if (u.length !== 1) return { type: 'none', reason: u.length ? 'More than one unknown' : 'Nothing to solve' };
    const sols = e.solve(u[0]);
    if (!sols || sols.length === 0) return { type: 'none', reason: 'No solution found' };
    return { type: 'solve', variable: u[0], solutions: sols.slice(0, 8).map(value) };
  }
  const ev = e.evaluate();
  if (ev.unknowns.length === 0) {
    const v = value(ev);
    if (/infty/.test(v.exact)) return { type: 'none', reason: 'Undefined (division by zero?)' };
    const m = new Map<string, string>();
    parts(e.json, m);
    m.delete(texOf(e));
    // keep the formula as it was read (the engine reorders terms)
    return { type: 'value', input: clean(tex), value: v, parts: [...m].map(([t, a]) => ({ tex: t, approx: a })) };
  }
  // indefinite integral: the engine directly, else by substitution, with the working
  if (e.operator === 'Integrate') {
    const r = indefinite(e.json, clean(tex));
    if (r) return r;
    if (unsolved(ev)) return { type: 'none', reason: 'No closed form found' };
  }
  // symbolic: report only if the engine actually did something (integral, derivative, simplification)
  const res = texOf(ev);
  if (res === texOf(e)) return { type: 'none', reason: 'Nothing to compute' };
  return { type: 'expression', input: clean(tex), result: res };
}

/** Numeric value of the right-hand side of the model's final answer, if it has one. */
function answerValue(tex: string): number | null {
  const parts = tex.split(/=|\\approx/).map((s) => s.trim()).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const e = ce.parse(parts[i].replace(/[.,]\s*$/, ''));
    if (!e.isValid || e.unknowns.length) continue;
    const a = approxOf(e.evaluate());
    if (a !== null) return a;
  }
  return null;
}

/** Does any part of the answer (split at =) equal one of the expected expressions? */
function compare(tex: string, expected: string[]): boolean | null {
  const parts = tex.split(/=|\\approx|,\s*\\quad|\\quad/).map((s) => s.trim().replace(/[.,]\s*$/, '')).filter(Boolean);
  const exp = expected.map((e) => ce.parse(e)).filter((e) => e.isValid);
  let sawParsable = false;
  for (const p of parts) {
    const a = ce.parse(p);
    if (!a.isValid) continue;
    for (const e of exp) {
      const r = equivalent(a, e);
      if (r) return true;
      if (r === false) sawParsable = true;
    }
  }
  return sawParsable ? false : null;
}

/** Is the last formula of an answer an antiderivative for the integral `integral`? null: can't tell. */
function checkAntiderivative(answer: string, integral: string): boolean | null {
  const p = integralParts(parseClean(integral).json);
  if (!p || p.lim) return null;
  const sides = answer.split(/=/).map((x) => x.trim().replace(/[.,]\s*$/, '')).filter(Boolean);
  const last = sides[sides.length - 1];
  if (!last || /\\int/.test(last)) return null;
  const F = ce.parse(last.replace(/\+\s*(C|c|K)\s*$/, ''));
  if (!F.isValid || !F.unknowns.includes(p.v) || F.unknowns.some((x) => x !== p.v)) return null;
  return isAntiderivative(F, p.body, p.v);
}

self.onmessage = (ev: MessageEvent<CalcRequest>) => {
  const req = ev.data;
  try {
    if (req.op === 'calc') postMessage({ id: req.id, result: calc(req.tex) });
    else if (req.op === 'answer') postMessage({ id: req.id, result: answerValue(req.tex) });
    else if (req.op === 'antiderivative') postMessage({ id: req.id, result: checkAntiderivative(req.tex, req.integral) });
    else postMessage({ id: req.id, result: compare(req.tex, req.expected) });
  } catch (e) {
    postMessage({ id: req.id, result: req.op === 'calc' ? { type: 'none', reason: String(e) } : null });
  }
};
