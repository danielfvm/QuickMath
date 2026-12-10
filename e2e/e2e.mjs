// Main flow: draw "3x + 5 = 20", select it, LaTeX → copy, Solve → follow-up.
// usage: node e2e.mjs [url]     (E2E_FLAGS=user to use only the README's Chromium flags)
import fs from 'node:fs';
import { launch, write, selectRect, waitCard, sleep, shots } from './common.mjs';

const url = process.argv[2] || 'http://localhost:5173/';
const timeout = +(process.env.E2E_TIMEOUT || 240000);
const { browser, page, errors } = await launch(url);
await page.screenshot({ path: shots + '0-empty.png' });

await write(page, '3x + 5 = 20', 380, 360, 56);
await page.screenshot({ path: shots + '1-drawn.png' });
await selectRect(page, 350, 330, 1000, 450);
await page.screenshot({ path: shots + '2-selected.png' });

const t0 = Date.now();
await page.click('#sel-bar [data-act="latex"]');
await sleep(1500);
await page.screenshot({ path: shots + '3-loading.png' });
await waitCard(page, 'latex', timeout);
console.log('backend chip:', await page.$eval('#model-chip', (e) => e.textContent.trim()));
console.log('LATEX:', await page.$eval('.card.kind-latex textarea', (t) => t.value).catch(() => null), `(${((Date.now() - t0) / 1000).toFixed(1)}s incl. load)`);
console.log('LATEX stats:', await page.$eval('.card.kind-latex .stats', (e) => e.textContent).catch(() => '-'));

const t1 = Date.now();
await page.click('#sel-bar [data-act="solve"]');
await sleep(1200);
await page.screenshot({ path: shots + '4-solving.png' });
await waitCard(page, 'solve', timeout);
console.log(`SOLVE done in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
console.log('SOLVE steps:', await page.$$eval('.card.kind-solve .calc-steps .md', (e) => e.map((x) => x.textContent.trim())));
console.log('SOLVE final:', await page.$eval('.card.kind-solve .final', (e) => e.innerText.replace(/\s+/g, ' ').trim()).catch(() => 'NO FINAL BOX'));
console.log('SOLVE stats:', await page.$eval('.card.kind-solve .stats', (e) => e.textContent).catch(() => '-'));
await page.screenshot({ path: shots + '5-solved.png' });

await page.click('.card.kind-latex .copy-latex');
await sleep(300);
console.log('copy button:', await page.$eval('.card.kind-latex .copy-latex', (b) => b.textContent.trim()), '| clipboard:', JSON.stringify(await page.evaluate(() => navigator.clipboard.readText())));
await page.click('.card.kind-latex .seg [data-fmt="display"]'); await page.click('.card.kind-latex .copy-latex'); await sleep(300);
console.log('clipboard display fmt:', JSON.stringify(await page.evaluate(() => navigator.clipboard.readText())));

await page.type('.card.kind-solve .followup input', 'How can I check that the answer is right?');
await page.keyboard.press('Enter');
await sleep(500);
await waitCard(page, 'solve', timeout);
console.log('FOLLOWUP:', (await page.$eval('.card.kind-solve .card-body', (e) => e.innerText)).split('How can I check that the answer is right?')[1]?.replace(/\s+/g, ' ').trim().slice(0, 200));
await page.screenshot({ path: shots + '6-followup.png' });

const img = await page.$eval('.card.kind-solve .thumb img', (i) => i.src);
fs.writeFileSync(shots + 'model-input.png', Buffer.from(img.split(',')[1], 'base64'));
console.log('ERRORS:', errors.length ? errors : 'none');
await browser.close();
