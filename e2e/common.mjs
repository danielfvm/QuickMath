// Shared test helpers: browser launch (GPU flags), handwriting glyphs, waiting for result cards.
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

export const shots = new URL('./shots/', import.meta.url).pathname;
fs.mkdirSync(shots, { recursive: true });

// E2E_FLAGS=user → only the flags from the README (what a person would use);
// default adds ANGLE/Vulkan flags so headless Chromium gets the real GPU.
const USER_FLAGS = ['--enable-features=Vulkan,UseSkiaRenderer,WebGPUService', '--enable-unsafe-webgpu', '--use-vulkan'];
const HEADLESS_GPU_FLAGS = ['--enable-features=Vulkan,UseSkiaRenderer,WebGPUService,VulkanFromANGLE,DefaultANGLEVulkan', '--use-angle=vulkan',
  '--enable-unsafe-webgpu', '--use-vulkan', '--ignore-gpu-blocklist', '--disable-vulkan-surface'];

export async function launch(url) {
  const browser = await puppeteer.launch({
    executablePath: process.env.CHROMIUM ?? '/usr/bin/chromium',
    headless: 'new',
    userDataDir: `${process.env.HOME}/.cache/chromium-headless/quickmath-e2e`,
    args: [...(process.env.E2E_FLAGS === 'user' ? USER_FLAGS : HEADLESS_GPU_FLAGS), '--window-size=1440,900'],
    defaultViewport: { width: 1440, height: 900 },
  });
  await browser.defaultBrowserContext().overridePermissions(new URL(url).origin, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 300)); });
  await page.goto(url, { waitUntil: 'networkidle0' });
  // fresh canvas and results (the model files stay cached in the profile's OPFS between runs)
  // tests read with the local copies of the reader models and may download the assistant
  await page.evaluate((extra) => {
    localStorage.clear();
    localStorage.setItem('quickmath.settings.v1', JSON.stringify({ readerBase: '/ocr-models/', baseUrl: '/models/', assistantOk: true, ...extra }));
  }, JSON.parse(process.env.QM_SETTINGS ?? '{}'));
  await page.reload({ waitUntil: 'networkidle0' });
  return { browser, page, errors };
}

// glyphs in a ~0.6 x 1 box
const circle = (cx, cy, rx, ry) => Array.from({ length: 25 }, (_, i) => [cx + rx * Math.sin(i / 24 * 2 * Math.PI), cy - ry * Math.cos(i / 24 * 2 * Math.PI)]);
export const G = {
  '3': [[[0, .12], [.3, 0], [.55, .1], [.55, .3], [.25, .48], [.58, .65], [.55, .9], [.3, 1], [0, .9]]],
  'x': [[[0, .35], [.6, 1]], [[.6, .35], [0, 1]]],
  '+': [[[.3, .3], [.3, .9]], [[0, .6], [.6, .6]]],
  '5': [[[.58, 0], [.08, 0], [.04, .45], [.35, .38], [.6, .6], [.55, .88], [.3, 1], [0, .92]]],
  '=': [[[0, .48], [.6, .48]], [[0, .74], [.6, .74]]],
  '2': [[[0, .2], [.25, 0], [.55, .12], [.55, .35], [0, 1], [.62, 1]]],
  '1': [[[.1, .2], [.35, 0], [.35, 1]]],
  '0': [circle(.3, .5, .3, .5)],
  'd': [circle(.27, .7, .25, .3), [[.55, 0], [.55, 1]]],
  '∫': [[[.55, .03], [.45, 0], [.35, .05], [.3, .25], [.27, 1.25], [.22, 1.5], [.12, 1.55], [0, 1.48]]],
};

export async function stroke(page, pts) {
  await page.mouse.move(pts[0][0], pts[0][1]);
  await page.mouse.down();
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    const n = Math.max(2, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 4));
    for (let k = 1; k <= n; k++) await page.mouse.move(x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n);
  }
  await page.mouse.up();
}
export async function glyph(page, ch, x, y, size) {
  for (const s of G[ch]) await stroke(page, s.map(([u, v]) => [x + u * size + (Math.random() - .5) * 2, y + v * size + (Math.random() - .5) * 2]));
}
export async function write(page, text, x, y, size) {
  for (const ch of text) {
    if (ch !== ' ') await glyph(page, ch, x, y, size);
    x += ch === ' ' ? size * 0.45 : size * 0.85;
  }
}
export async function selectRect(page, x0, y0, x1, y1) {
  await page.keyboard.press('v');
  await page.mouse.move(x0, y0); await page.mouse.down(); await page.mouse.move(x1, y1, { steps: 10 }); await page.mouse.up();
  await page.waitForSelector('#sel-bar:not([hidden])');
}
/** Wait until the newest card of `kind` has finished (stats line or error shown). */
export async function waitCard(page, kind, timeout = 240000) {
  await page.waitForFunction((k) => {
    const c = document.querySelector(`.card.kind-${k}`);
    return c && !c.classList.contains('running') && /tok\/s|solved by the calculator|read [\d.]+ s|Download and continue|Error|Stopped/.test(c.textContent);
  }, { timeout, polling: 250 }, kind);
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// scribbles like the user's examples (screen coords): a fast up-down zigzag moving right,
// and a wider, looser one followed by a horizontal overstroke
export function scribble(x, y, w, h, waves, jitter = 6) {
  const pts = [];
  for (let i = 0; i <= waves * 2; i++) pts.push([x + (w * i) / (waves * 2) + (Math.random() - .5) * jitter, (i % 2 ? y : y + h) + (Math.random() - .5) * jitter]);
  return pts;
}
export function scribbleWide(x, y, w, h) {
  return [...scribble(x, y, w, h, 4, 14), [x + w * 0.1, y + h * 0.15], [x + w * 0.95, y + h * 0.1], [x + w, y + h * 0.9]];
}
