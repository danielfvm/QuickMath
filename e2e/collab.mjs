// Two people on one board: host shares, guest joins by link, both draw, undo, erase, leave.
// Needs a local connection server: `npm run peer` (port 9000, path /quickmath).
import { launch, glyph, stroke, scribble, sleep, shots } from './common.mjs';

const url = process.argv[2] ?? 'http://localhost:5173/';
const signal = process.env.QM_SIGNAL ?? 'http://localhost:9000/quickmath';
const { browser, page: host, errors } = await launch(url);
const ctx = await browser.createBrowserContext(); // separate storage: a different person
const guest = await ctx.newPage();
guest.on('pageerror', (e) => errors.push('guest pageerror: ' + e.message));
guest.on('console', (m) => { if (m.type() === 'error') errors.push('guest console: ' + m.text().slice(0, 300)); });

const useSignal = (p) => p.evaluate((s) => localStorage.setItem('quickmath.settings.v1', JSON.stringify({ signal: s, readerBase: '/ocr-models/', baseUrl: '/models/' })), signal);
const count = (p) => p.evaluate(() => window.quickmath.board.strokes.length);
const until = (p, f, arg, timeout = 10000) => p.waitForFunction(f, { timeout, polling: 50 }, arg);

await useSignal(host); await host.reload({ waitUntil: 'networkidle0' });
await host.keyboard.press('b'); // B selects the pen
console.log('B → tool:', await host.evaluate(() => window.quickmath.board.tool));
await glyph(host, '3', 300, 300, 60);
console.log('host strokes before sharing:', await count(host));

// guest has their own board first
await guest.goto(url, { waitUntil: 'networkidle0' });
await guest.evaluate(() => localStorage.clear());
await useSignal(guest); await guest.reload({ waitUntil: 'networkidle0' });
await guest.keyboard.press('p');
await glyph(guest, '0', 600, 600, 50);
const guestOwn = await count(guest);

// host shares
await host.click('#btn-share');
await host.$eval('#share-name', (i) => { i.value = 'Ada'; i.dispatchEvent(new Event('change')); });
await host.click('#share-start');
await until(host, () => window.quickmath.collab.state === 'hosting');
const link = await host.$eval('#share-link', (i) => i.value);
console.log('link:', link);
await host.screenshot({ path: shots + 'c1-host-dialog.png' });
await host.keyboard.press('Escape');

// guest opens the link → join dialog
await guest.goto(link, { waitUntil: 'networkidle0' });
await guest.waitForSelector('#dlg-share[open] #join-name');
await guest.$eval('#join-name', (i) => { i.value = 'Bob'; });
await guest.click('#dlg-share button[value=join]');
await until(guest, () => window.quickmath.collab.state === 'joined');
console.log('guest sees host board:', await count(guest), '(host has', await count(host) + ')');
await until(host, () => window.quickmath.collab.people.size === 2);
console.log('host people:', await host.evaluate(() => [...window.quickmath.collab.people.values()].map((p) => p.name)));

// live drawing: guest's stroke in progress shows on the host before it ends
await guest.keyboard.press('p');
await guest.mouse.move(500, 300); await guest.mouse.down();
for (let i = 1; i <= 10; i++) await guest.mouse.move(500 + i * 10, 300 + i * 4);
await sleep(200);
const liveSeen = await host.evaluate(() => window.quickmath.board['remoteLive'].size);
await guest.mouse.up();
await until(host, (n) => window.quickmath.board.strokes.length === n, await count(guest));
console.log('live stroke seen on host:', liveSeen === 1, '| after commit: host', await count(host), 'guest', await count(guest));

// cursor of the guest on the host screen
await guest.mouse.move(700, 450);
await until(host, () => document.querySelectorAll('#cursors .cursor').length === 1);
console.log('guest cursor on host:', await host.$eval('#cursors .cursor', (c) => c.textContent));

// host draws, guest sees it; host undoes, guest sees that too
await glyph(host, 'x', 400, 450, 50);
const afterX = await count(host);
await until(guest, (n) => window.quickmath.board.strokes.length === n, afterX);
await host.keyboard.down('Control'); await host.keyboard.press('z'); await host.keyboard.up('Control');
await until(guest, (n) => window.quickmath.board.strokes.length === n, await count(host));
console.log('undo synced: host', await count(host), 'guest', await count(guest));

// guest scribbles out a stroke of the host's: removed everywhere, no leftover live stroke
await glyph(host, '5', 700, 250, 50);
await until(guest, (n) => window.quickmath.board.strokes.length === n, await count(host));
const beforeScribble = await count(host);
await guest.keyboard.press('b');
await stroke(guest, scribble(690, 245, 50, 60, 6));
await until(host, (n) => window.quickmath.board.strokes.length === n, beforeScribble - 1);
await sleep(300);
console.log('scribble synced: host', await count(host), 'guest', await count(guest), '| ghost live strokes on host:', await host.evaluate(() => window.quickmath.board['remoteLive'].size));

// guest erases a stroke of the host's
await guest.keyboard.press('e');
await guest.mouse.move(270, 280); await guest.mouse.down(); await guest.mouse.move(340, 330, { steps: 12 }); await guest.mouse.up();
await until(host, (n) => window.quickmath.board.strokes.length === n, await count(guest));
const sameIds = await Promise.all([host, guest].map((p) => p.evaluate(() => window.quickmath.board.strokes.map((s) => s.id).sort().join())));
console.log('erase synced:', await count(host), await count(guest), '| identical boards:', sameIds[0] === sameIds[1]);
await host.screenshot({ path: shots + 'c2-host.png' });
await guest.screenshot({ path: shots + 'c3-guest.png' });

// a third person joins late and gets the current board
const ctx3 = await browser.createBrowserContext();
const third = await ctx3.newPage();
await third.goto(url, { waitUntil: 'networkidle0' }); await useSignal(third);
await third.goto(link, { waitUntil: 'networkidle0' });
await third.waitForSelector('#dlg-share[open] #join-name');
await third.click('#dlg-share button[value=join]');
await until(third, () => window.quickmath.collab.state === 'joined');
await glyph(third, '1', 800, 300, 50);
await until(guest, (n) => window.quickmath.board.strokes.length === n, await count(third));
console.log('third person: relayed to guest:', await count(guest) === await count(third), '| people on guest:', await guest.evaluate(() => window.quickmath.collab.people.size));
await ctx3.close();
await until(host, () => window.quickmath.collab.people.size === 2);

// guest leaves: own board comes back
await guest.click('#btn-share');
await guest.click('#share-leave');
await sleep(300);
console.log('guest left: own board back:', await count(guest) === guestOwn, `(${await count(guest)} strokes)`, '| url:', await guest.evaluate(() => location.search || '(clean)'));
await until(host, () => window.quickmath.collab.people.size === 1);
console.log('host sees guest gone:', true);

// rejoin, then the host stops sharing: guest is told
await guest.goto(link, { waitUntil: 'networkidle0' });
await guest.waitForSelector('#dlg-share[open] #join-name');
await guest.click('#dlg-share button[value=join]');
await until(guest, () => window.quickmath.collab.state === 'joined');
await host.click('#btn-share'); await host.click('#share-stop');
await until(guest, () => window.quickmath.collab.state === 'disconnected', undefined, 15000);
console.log('host stopped → guest state:', await guest.evaluate(() => window.quickmath.collab.state), '| share button:', await guest.$eval('#btn-share', (b) => b.textContent.trim()));
await guest.screenshot({ path: shots + 'c4-guest-disconnected.png' });

console.log('ERRORS:', errors.filter((e) => !/favicon/.test(e)).join('\n') || 'none');
await browser.close();
