// Tool checks: highlighter is excluded from model input, eraser, undo/redo, zoom, Ask, dark mode, narrow layout.
import { launch, write, stroke, scribble, scribbleWide, sleep, shots, waitCard } from './common.mjs';
const { browser: b, page: p, errors } = await launch('http://localhost:5173/');
const n = () => p.evaluate(() => window.quickmath.board.strokes.length);
const line = async (x0, y0, x1, y1) => { await p.mouse.move(x0, y0); await p.mouse.down(); await p.mouse.move(x1, y1, { steps: 12 }); await p.mouse.up(); };
const before = await n();
await p.keyboard.press('p'); await line(400, 600, 520, 600);           // a pen stroke "−"
await p.keyboard.press('h'); await line(380, 380, 820, 380);           // highlight over the equation
console.log('strokes +2:', (await n()) - before === 2);
await p.keyboard.press('e'); await p.mouse.move(460, 590); await p.mouse.down(); await p.mouse.move(460, 610, { steps: 4 }); await p.mouse.up();
console.log('eraser removed pen stroke:', (await n()) - before === 1);
await p.keyboard.down('Control'); await p.keyboard.press('z'); await p.keyboard.up('Control');
console.log('undo restores it:', (await n()) - before === 2);
await p.keyboard.down('Control'); await p.keyboard.down('Shift'); await p.keyboard.press('z'); await p.keyboard.up('Shift'); await p.keyboard.up('Control');
console.log('redo erases again:', (await n()) - before === 1);
// export ignores highlighter: select all and export
const kinds = await p.evaluate(async () => { const q = window.quickmath.board; q.selectAll(); const r = await q.exportRegion(q.selectedStrokes()); return { sel: q.selectedStrokes().map((s) => s.kind), w: r && r.rect.w }; });
console.log('selection kinds:', [...new Set(kinds.sel)], 'export width (pen only):', Math.round(kinds.w));
// Ask: the reader reads, then the big assistant is needed: the user is asked first
await p.keyboard.press('b');
await write(p, '3x+5=20', 300, 250, 50);
await p.evaluate(() => { window.quickmath.board.selectAll(); window.quickmath.settings.assistantOk = false; });
await p.click('#sel-bar [data-act="ask"]');
await p.type('#ask-box input', 'What is x?'); await p.keyboard.press('Enter');
await p.waitForSelector('.card.kind-ask', { timeout: 5000 });
console.log('ask cards:', await p.$$eval('.card.kind-ask', (e) => e.length));
await p.waitForFunction(() => { const c = document.querySelector('.card.kind-ask'); return c && !c.classList.contains('running') && /tok\/s|Download and continue|Error/.test(c.textContent); }, { timeout: 120000, polling: 250 });
console.log('ASK:', (await p.$eval('.card.kind-ask .card-body', (e) => e.innerText)).replace(/\s+/g, ' ').slice(0, 220));
console.log('assistant still not loading:', await p.evaluate(() => window.quickmath.engine.state));
await p.screenshot({ path: shots + '3b-assistant-prompt.png' });

// Scribble to erase
await p.evaluate(() => window.quickmath.board.clearAll());
await p.keyboard.press('b');
await write(p, '3x+5', 300, 250, 60);
const glyphs = await n();
await stroke(p, scribble(285, 245, 230, 75, 7));
console.log('SCRIBBLE (zigzag) erased all:', await n() === 0, `(${glyphs} strokes before)`);
await p.keyboard.down('Control'); await p.keyboard.press('z'); await p.keyboard.up('Control');
console.log('SCRIBBLE undo restores:', await n() === glyphs);
await stroke(p, scribbleWide(378, 240, 105, 85));
const left = await p.evaluate(() => window.quickmath.board.strokes.map((s) => Math.round(s.points[0][0])));
console.log('SCRIBBLE (wide, over "+5" only):', await n() < glyphs && await n() >= 3 ? `erased ${glyphs - await n()}, kept ${await n()}` : `✗ ${await n()} left`, '| kept start x:', left.join(','));
const k0 = await n();
await stroke(p, scribble(700, 500, 200, 80, 7));
console.log('SCRIBBLE over empty space stays as ink:', await n() === k0 + 1);
const k1 = await n();
const mmm = []; for (let i = 0; i < 3; i++) { const x = 300 + i * 40; mmm.push([x, 640], [x + 5, 600], [x + 15, 600], [x + 20, 640], [x + 25, 600], [x + 35, 600], [x + 40, 640]); }
await stroke(p, mmm);
console.log('cursive "mmm" in free space stays:', await n() === k1 + 1);
// turned off in Settings: a scribble is just ink
await p.click('#btn-settings');
await p.$eval('#dlg-settings [name=scribbleErase]', (c) => { c.checked = false; });
await p.click('#dlg-settings button[value=ok]');
const k2 = await n();
await stroke(p, scribble(285, 245, 120, 75, 7));
console.log('setting off: scribble kept, nothing erased:', await n() === k2 + 1, '| stored setting:', await p.evaluate(() => JSON.parse(localStorage.getItem('quickmath.settings.v1')).scribbleErase));
await p.screenshot({ path: shots + '3c-scribble.png' });

// Circle to select (off by default): a pen loop around writing selects it instead of drawing
await p.evaluate(() => window.quickmath.board.clearAll());
await p.keyboard.press('b');
await write(p, '3x+5=20', 330, 300, 50);
const w0 = await n();
// like a hand-drawn lasso: an ellipse that overshoots its start a little
const loop = (cx, cy, rx, ry, turns = 1.1) => Array.from({ length: 60 }, (_, i) => { const t = -1.9 + (i / 59) * turns * 2 * Math.PI; return [cx + rx * Math.cos(t) * (1 + 0.04 * Math.sin(3 * t)), cy + ry * Math.sin(t)]; });
await stroke(p, loop(480, 325, 230, 90));
console.log('LASSO off (default): loop kept as ink:', await n() === w0 + 1, '| selected:', await p.evaluate(() => window.quickmath.board.selection.size));
await p.keyboard.down('Control'); await p.keyboard.press('z'); await p.keyboard.up('Control');
await p.click('#btn-settings');
await p.$eval('#dlg-settings [name=lassoSelect]', (c) => { c.checked = true; });
await p.click('#dlg-settings button[value=ok]');
await stroke(p, loop(480, 325, 230, 90));
console.log('LASSO on: selected', await p.evaluate(() => window.quickmath.board.selection.size), 'of', w0, '| no ink added:', await n() === w0, '| tool still pen:', await p.evaluate(() => window.quickmath.board.tool), '| action bar shown:', await p.$eval('#sel-bar', (e) => !e.hidden));
await p.screenshot({ path: shots + '3e-lasso.png' });
await p.keyboard.press('s'); await sleep(300); await waitCard(p, 'solve');
console.log('LASSO then S solves it:', await p.$eval('.card.kind-solve .final', (e) => e.innerText.replace(/\s+/g, ' ')).catch(() => 'no final'));
await stroke(p, [[200, 600], [260, 620]]);
console.log('next pen stroke deselects:', await p.evaluate(() => window.quickmath.board.selection.size) === 0, '| and is ink:', await n() === w0 + 1);
const w1 = await n();
await stroke(p, loop(800, 650, 60, 60));
console.log('loop around nothing stays ink (a "0"):', await n() === w1 + 1);
await stroke(p, loop(330, 325, 60, 60, 0.6));
console.log('half a loop stays ink:', await n() === w1 + 2, '| selected:', await p.evaluate(() => window.quickmath.board.selection.size));
await p.click('#btn-settings');
await p.$eval('#dlg-settings [name=lassoSelect]', (c) => { c.checked = false; });
await p.click('#dlg-settings button[value=ok]');

// Copy, cut and paste (through the real clipboard events)
await p.evaluate(() => window.quickmath.board.clearAll());
await p.keyboard.press('b');
await write(p, '3x', 300, 250, 60);
const k3 = await n();
const key = async (k, cmd) => { await p.keyboard.down('Control'); await p.keyboard.press(k, { commands: [cmd] }); await p.keyboard.up('Control'); await sleep(150); };
const bounds = () => p.evaluate(() => { const b = window.quickmath.board.selectionBounds(); return b && { x: Math.round(b.x), y: Math.round(b.y) }; });
await p.evaluate(() => window.quickmath.board.selectAll());
const b0 = await bounds();
await key('KeyC', 'Copy');
await p.mouse.move(700, 600);
await key('KeyV', 'Paste');
const b1 = await bounds();
console.log('PASTE: strokes', k3, '→', await n(), '| pasted copy selected:', await p.evaluate(() => window.quickmath.board.selection.size), '| moved to pointer:', b1 && b1.x > b0.x + 250 && b1.y > b0.y + 250);
await key('KeyV', 'Paste');
const b2 = await bounds();
console.log('PASTE again at the same spot: shifted:', b2.x > b1.x && b2.y > b1.y, '| strokes', await n());
await p.keyboard.down('Control'); await p.keyboard.press('z'); await p.keyboard.up('Control');
console.log('undo removes one paste:', await n() === k3 * 2);
await p.evaluate(() => window.quickmath.board.selectAll());
await key('KeyX', 'Cut');
console.log('CUT removes the selection:', await n() === 0, '| clipboard tagged:', (await p.evaluate(() => navigator.clipboard.readText())).startsWith('quickmath-strokes:'));
await p.mouse.move(500, 700);
await key('KeyV', 'Paste');
console.log('paste after cut:', await n() === k3 * 2);
await p.evaluate(() => navigator.clipboard.writeText('quickmath-strokes:[{"kind":"pen","color":"x","size":"NaN","points":"bad"}]'));
await key('KeyV', 'Paste');
console.log('malformed clipboard ignored:', await n() === k3 * 2);
const tab2 = await b.newPage();
await tab2.goto('http://localhost:5173/', { waitUntil: 'networkidle0' });
await p.bringToFront(); await p.evaluate(() => window.quickmath.board.selectAll()); await key('KeyC', 'Copy');
await tab2.bringToFront(); await tab2.evaluate(() => window.quickmath.board.clearAll()); await tab2.mouse.move(600, 400);
await tab2.keyboard.down('Control'); await tab2.keyboard.press('KeyV', { commands: ['Paste'] }); await tab2.keyboard.up('Control'); await sleep(200);
console.log('paste into another tab:', await tab2.evaluate(() => window.quickmath.board.strokes.length), 'strokes');
await tab2.close(); await p.bringToFront();
await p.screenshot({ path: shots + '3d-paste.png' });
// a new result scrolls the results list back to the top
await p.evaluate(() => window.quickmath.board.clearAll());
await p.keyboard.press('b');
await write(p, '3x+5=20', 300, 250, 50);
for (let i = 0; i < 4; i++) { await p.evaluate(() => window.quickmath.board.selectAll()); await p.click('#sel-bar [data-act="latex"]'); await sleep(300); await p.waitForFunction(() => !document.querySelector('.card.running'), { timeout: 60000 }); }
await p.$eval('#cards', (c) => { c.scrollTop = c.scrollHeight; });
const scrolledDown = await p.$eval('#cards', (c) => c.scrollTop);
await p.evaluate(() => window.quickmath.board.selectAll()); await p.click('#sel-bar [data-act="solve"]');
await sleep(900);
console.log('NEW RESULT in view: list was at', scrolledDown, 'px, now at', await p.$eval('#cards', (c) => c.scrollTop), '| newest is a solution:', await p.$eval('#cards .card', (c) => c.classList.contains('kind-solve')));
// Ctrl + drag zooms around the point pressed (up: in, down: out), and draws nothing
await p.keyboard.press('b');
const cz = () => p.evaluate(() => window.quickmath.board.cam.zoom);
const anchor = () => p.evaluate(() => { const w = window.quickmath.board.toWorld(500, 400); return [w.x.toFixed(2), w.y.toFixed(2)].join(','); });
const s0 = await n(), z0d = await cz(), a0 = await anchor();
await p.keyboard.down('Control'); await p.mouse.move(500, 400); await p.mouse.down(); await p.mouse.move(500, 300, { steps: 10 });
const zIn = await cz();
await p.mouse.move(500, 550, { steps: 10 }); await p.mouse.up(); await p.keyboard.up('Control');
const zOut = await cz();
console.log('CTRL-DRAG zoom: in', zIn > z0d * 1.5, '| out', zOut < z0d, '| point pressed stays put:', await anchor() === a0, '| nothing drawn:', await n() === s0, `(${z0d.toFixed(2)} → ${zIn.toFixed(2)} → ${zOut.toFixed(2)})`);
await p.evaluate(() => window.quickmath.board.resetZoom());
// zoom with ctrl+wheel
const z0 = await p.evaluate(() => window.quickmath.board.cam.zoom);
await p.keyboard.down('Control'); await p.mouse.move(600, 400); await p.mouse.wheel({ deltaY: -300 }); await p.keyboard.up('Control');
console.log('zoom in:', (await p.evaluate(() => window.quickmath.board.cam.zoom)) > z0);
await p.keyboard.press('Escape'); await p.keyboard.press('0');
await p.screenshot({ path: shots + '7-tools.png' });
// light / dark: follows the system by default; the top-bar button and Settings override it
const bg = () => p.evaluate(() => { const c = document.querySelector('#board'); const x = document.createElement('canvas'); x.width = x.height = 1; x.getContext('2d').drawImage(c, 5, 300, 1, 1, 0, 0, 1, 1); const d = x.getContext('2d').getImageData(0, 0, 1, 1).data; return d[0] + d[1] + d[2] < 200 ? 'dark' : 'light'; });
await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]); await sleep(200);
console.log('THEME system light:', await bg());
await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]); await sleep(200);
console.log('THEME system dark:', await bg(), '| button:', await p.$eval('#btn-theme', (b) => b.title));
await p.click('#btn-theme'); await sleep(200);
console.log('THEME button → light (system still dark):', await bg(), '| saved:', await p.evaluate(() => JSON.parse(localStorage.getItem('quickmath.settings.v1')).theme));
await p.reload({ waitUntil: 'networkidle0' }); await sleep(300);
console.log('THEME kept after reload:', await bg(), '| attr before app code:', await p.evaluate(() => document.documentElement.dataset.theme));
await p.click('#btn-settings');
await p.select('#dlg-settings select[name=theme]', 'system');
await p.click('#dlg-settings button[value=ok]'); await sleep(200);
console.log('THEME settings → system:', await bg());
await p.click('#btn-theme'); await sleep(200);
console.log('THEME button → light again:', await bg());
await p.click('#btn-theme'); await sleep(200);
console.log('THEME button → dark:', await bg());
await p.screenshot({ path: shots + '8-dark.png' });
await p.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
await new Promise((r) => setTimeout(r, 400));
await p.screenshot({ path: shots + '9-mobile.png' });
console.log('ERRORS:', errors.length ? errors : 'none');
await b.close();
