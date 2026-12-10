// The user's example (∫₁⁵ x² dx =) through the drawing path, Stop during Solve, and switching to Q8 in Settings.
import fs from 'node:fs';
import { launch, glyph, selectRect, waitCard, sleep, shots } from './common.mjs';

const url = process.argv[2] || 'http://localhost:5173/';
const { browser, page, errors } = await launch(url);

// ∫ with small limits, x², dx =
const X = 420, Y = 330;
await page.keyboard.press('p');
await glyph(page, '∫', X, Y, 70);
await glyph(page, '5', X + 42, Y - 30, 24);
await glyph(page, '1', X - 8, Y + 112, 24);
await glyph(page, 'x', X + 60, Y + 20, 56);
await glyph(page, '2', X + 102, Y + 8, 24);
await glyph(page, 'd', X + 140, Y + 20, 56);
await glyph(page, 'x', X + 185, Y + 20, 56);
await glyph(page, '=', X + 245, Y + 20, 56);
await selectRect(page, X - 40, Y - 50, X + 320, Y + 160);

const latex = async () => {
  const before = await page.$$eval('.card.kind-latex', (e) => e.length);
  await page.click('#sel-bar [data-act="latex"]');
  await page.waitForFunction((n) => document.querySelectorAll('.card.kind-latex').length > n, {}, before);
  await waitCard(page, 'latex');
  return page.$eval('.card.kind-latex textarea', (t) => t.value);
};
const q4 = await latex();
const ok = (s) => /\\int/.test(s) && /_\{?1\}?/.test(s) && /\^\{?5\}?/.test(s) && /x\^\{?2\}?/.test(s);
console.log('READER LaTeX:', q4, ok(q4) ? '✓' : '✗ (missing \\int, limits or x^2)', '|', await page.$eval('.card.kind-latex .stats', (e) => e.textContent), '| chip:', await page.$eval('#model-chip', (e) => e.textContent.trim()));
await page.screenshot({ path: shots + 'm1-integral.png' });
fs.writeFileSync(shots + 'model-input-integral.png', Buffer.from((await page.$eval('.card.kind-latex .thumb img', (i) => i.src)).split(',')[1], 'base64'));

// Solve reads first, then solves from the LaTeX; check the "Read as" line and the answer
await page.click('#sel-bar [data-act="solve"]');
await waitCard(page, 'solve');
console.log('SOLVE read as:', await page.$eval('.card.kind-solve .read-tex annotation', (e) => e.textContent).catch(() => 'NO READ LINE'));
console.log('SOLVE final:', await page.$eval('.card.kind-solve .final', (e) => e.innerText.replace(/\s+/g, ' ')).catch(() => 'NO FINAL BOX'), '| stats:', await page.$eval('.card.kind-solve .stats', (e) => e.textContent));
const calcFinal = (p) => p.$eval('.card.kind-solve .final[data-source="calculator"] annotation', (e) => e.textContent).catch(() => 'NO CALCULATOR FINAL');
const calcSteps = (p) => p.$$eval('.card.kind-solve .calc-steps .md', (e) => e.map((x) => x.innerText.replace(/\s+/g, ' ').slice(0, 70)));
console.log('SOLVE calculator final:', await calcFinal(page), '| steps:', await calcSteps(page));
// the AI explanation is optional and checked against the calculator
await page.click('.card.kind-solve .act-explain');
await sleep(300);
await waitCard(page, 'solve');
console.log('SOLVE explain check:', await page.$eval('.card.kind-solve .ai-explain .check', (e) => e.innerText.trim()).catch(() => 'NO CHECK'));
// Fix → change the upper limit to 3 → Solve again (expects 26/3)
await page.click('.card.kind-solve .act-read-edit');
await page.$eval('.card.kind-solve .read-src', (t) => { t.value = '\\int_{1}^{3} x^{2}\\,dx ='; t.dispatchEvent(new Event('input', { bubbles: true })); });
await page.click('.card.kind-solve .act-read-apply');
await sleep(300);
await waitCard(page, 'solve');
console.log('FIXED read as:', await page.$eval('.card.kind-solve .read-tex annotation', (e) => e.textContent), '| final:', await calcFinal(page), '| AI section gone:', !(await page.$('.card.kind-solve .ai-explain')));
await page.screenshot({ path: shots + 'm1b-solve.png' });

// Ask with a one-word question (this used to trigger the OCR mode). The assistant is only
// downloaded after the user agrees (unless it's already stored from an earlier run).
await page.evaluate(() => { window.quickmath.settings.assistantOk = false; });
await page.click('#sel-bar [data-act="ask"]');
await page.type('#ask-box input', 'solve'); await page.keyboard.press('Enter');
await page.waitForSelector('.card.kind-ask');
await waitCard(page, 'ask');
const gate = await page.$('.card.kind-ask .act-allow-assistant');
console.log('ASK gate:', gate ? await page.$eval('.card.kind-ask .needs-assistant p', (e) => e.textContent.trim()) : 'no prompt (assistant already stored)');
if (gate) { await gate.click(); await sleep(300); await waitCard(page, 'ask'); }
const ask = await page.$eval('.card.kind-ask .card-body', (e) => e.innerText);
console.log('ASK "solve":', /carefully scan|locate text/i.test(ask) ? 'OCR MODE ✗' : 'ok', /124/.test(ask) ? '124/3 ✓' : '✗ no 124/3');

// Calculator: type √17·sin(0.7) into the LaTeX card, check the calculator line, then "Solve this"
await page.$eval('.card.kind-latex textarea', (t) => { t.value = '\\sqrt{17}\\cdot\\sin(0.7)='; t.dispatchEvent(new Event('input', { bubbles: true })); });
await page.waitForFunction(() => /2\.656/.test(document.querySelector('.card.kind-latex .calc')?.textContent ?? ''), { timeout: 15000 });
console.log('LATEX calculator:', await page.$eval('.card.kind-latex .calc-tex annotation', (e) => e.textContent));
await page.click('.card.kind-latex .act-solve-latex');
await sleep(300);
await waitCard(page, 'solve');
console.log('SQRT·SIN final:', await calcFinal(page), '| steps:', await calcSteps(page));
await page.screenshot({ path: shots + 'm1c-calc.png' });

// Multi-line work (the user's partial-derivative exercise): lines stay separate, f_x is checked, f_y computed
await page.$eval('.card.kind-latex textarea', (t) => { t.value = 'f(x,y) = \\frac{x^2}{1+y^2}\nf_x = \\frac{2x}{1+y^2}\nf_y = ?'; t.dispatchEvent(new Event('input', { bubbles: true })); });
await page.waitForFunction(() => /f_y/.test(document.querySelector('.card.kind-latex .calc annotation')?.textContent ?? ''), { timeout: 15000 });
console.log('MULTI calculator:', await page.$eval('.card.kind-latex .calc annotation', (e) => e.textContent));
await page.click('.card.kind-latex .act-solve-latex');
await sleep(300);
await waitCard(page, 'solve');
console.log('MULTI read rows:', await page.$$eval('.card.kind-solve .read-tex .tex-lines > div', (e) => e.length));
console.log('MULTI final:', await calcFinal(page), '| steps:', (await calcSteps(page)).length);
await page.screenshot({ path: shots + 'm1d-multiline.png' });

// Two drawn lines: the reader reads them one by one
await page.click('.card.kind-solve .act-locate').catch(() => {});
await page.keyboard.press('Escape');
const L2 = { x: 330, y: 560 };
await page.evaluate(() => window.quickmath.board.clearAll());
await page.keyboard.press('b');
const { write } = await import('./common.mjs');
await write(page, '3x+5=20', L2.x, L2.y, 50);
await write(page, '3x=15', L2.x, L2.y + 80, 50);
await selectRect(page, L2.x - 30, L2.y - 30, L2.x + 420, L2.y + 160);
await latex();
console.log('TWO LINES LaTeX:', JSON.stringify(await page.$eval('.card.kind-latex textarea', (t) => t.value)), '| raw:', JSON.stringify(await page.$eval('.card.kind-latex .raw', (e) => e.textContent)));
await page.screenshot({ path: shots + 'm1f-two-lines.png' });

// The user's actual photo through the image path (read → calculator)
const png = (await import('node:fs')).readFileSync(new URL('../testdata/partial.png', import.meta.url)).toString('base64');
await page.evaluate((d) => window.quickmath.startCard('solve', 'data:image/png;base64,' + d, { x: 0, y: 0, w: 448, h: 430 }), png);
await sleep(300);
await waitCard(page, 'solve');
console.log('PHOTO read as:', await page.$$eval('.card.kind-solve .read-tex annotation', (e) => e.map((x) => x.textContent).join(' | ')));
console.log('PHOTO final:', await calcFinal(page));
await page.click('.card.kind-solve .act-explain');
await sleep(300);
await waitCard(page, 'solve');
console.log('PHOTO explain check:', await page.$eval('.card.kind-solve .ai-explain .check', (e) => e.innerText.trim()).catch(() => 'NO CHECK'));
await page.screenshot({ path: shots + 'm1e-photo.png' });

// Stop shortly after the first text arrives (an AI explanation)
await page.click('.card.kind-solve .act-explain');
await page.waitForFunction(() => document.querySelector('.card.running .badge')?.textContent.includes('Writing'), { timeout: 60000, polling: 20 });
await sleep(300);
await page.click('.card.running .act-stop');
await page.waitForFunction(() => !document.querySelector('.card.running'), { timeout: 30000, polling: 100 });
const stopped = await page.$$eval('.card.kind-solve', (cs) => cs.map((c) => ({ badge: c.querySelector('.badge')?.textContent, error: !!c.querySelector('.error'), stats: c.querySelector('.stats')?.textContent })).find((x) => x.badge === 'Stopped') ?? 'NO STOPPED CARD');
console.log('STOP:', stopped);

// Settings → the small reader, then MiniCPM as reader; LaTeX again each time
await selectRect(page, L2.x - 30, L2.y - 30, L2.x + 420, L2.y + 160);
for (const [id, re] of [['s2t', /screen2tex(?!-)/], ['minicpm', /MiniCPM/]]) {
  await page.click('#btn-settings');
  await page.select('#dlg-settings select[name=reader]', id);
  await page.click('#dlg-settings button[value=ok]');
  const t = await latex();
  console.log(`READER ${id}:`, JSON.stringify(t), '|', await page.$eval('.card.kind-latex .stats', (e) => e.textContent), '| chip ok:', re.test(await page.$eval('#model-chip', (e) => e.textContent)));
}
// Settings → storage size → Delete
page.on('dialog', (d) => d.accept());
await page.click('#btn-settings');
await page.waitForFunction(() => /GB stored|Nothing/.test(document.querySelector('#cache-size')?.textContent ?? ''), { timeout: 10000 });
console.log('stored before:', await page.$eval('#cache-size', (e) => e.textContent));
await page.click('#btn-clear-cache');
await page.waitForFunction(() => /Nothing stored/.test(document.querySelector('#cache-size')?.textContent ?? ''), { timeout: 30000 });
console.log('stored after:', await page.$eval('#cache-size', (e) => e.textContent), '| chip:', await page.$eval('#model-chip', (e) => e.textContent.trim()));
await page.screenshot({ path: shots + 'm2-settings.png' });
console.log('ERRORS:', errors.length ? errors : 'none');
await browser.close();
