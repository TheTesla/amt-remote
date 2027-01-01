// Operates the page in a real browser against the simulated PC.
// Uses the installed Chrome, or the browser named in CHROME_PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startMemtestSite } from '../sim/memtest.js';

const executablePath = process.env.CHROME_PATH;
const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' }).catch((e) => { if (process.env.CI) throw e; });

test('the page controls a PC from adding it to quitting', { skip: !browser && 'kein Chrome gefunden', timeout: 90000 }, async (t) => {
  process.env.PORT = '0';
  const site = await startMemtestSite({ '9.20': Buffer.alloc(2048 * 30, 3) });
  process.env.PLUGIN_SOURCE = site.url;
  const { app, web, redirection } = await import('../sim/demo.js');
  const images = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-'));
  fs.writeFileSync(path.join(images, 'test.iso'), Buffer.alloc(2048 * 1000, 7));
  const p = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  p.setDefaultTimeout(8000);
  const broken = [];
  p.on('pageerror', (e) => broken.push(e.message));
  t.after(async () => { await browser.close(); await site.close(); fs.rmSync(images, { recursive: true }); setTimeout(() => process.exit(), 200).unref(); });
  const visible = (s) => p.waitForSelector(`${s}:not([hidden])`);
  const closed = () => p.waitForFunction(() => !document.querySelector('dialog').open);
  const power = (s) => p.waitForFunction((x) => document.querySelector('#power-state').textContent === x, s);
  const keys = () => redirection.input.filter((e) => e[0] === 'key');
  const confirm = async () => { await p.waitForSelector('dialog[open]'); await p.click('dialog .primary'); await closed(); };
  const F = (n) => 0xffbd + n;
  const bootSettings = () => web.calls.filter((x) => x[1] === 'Put').at(-1)[2];

  await t.test('Enter confirms when adding a PC', async () => {
    await p.goto(app.url);
    await p.click('#add-host');
    await p.locator('dialog input').first().fill('127.0.0.1');
    await p.keyboard.press('Enter');
    await p.waitForSelector('dialog input[type=password]');
  });
  await t.test('Escape and the button cancel', async () => {
    await p.keyboard.press('Escape');
    await closed();
    await p.locator('#hosts .open').first().click();
    await p.waitForSelector('dialog input[type=password]');
    await p.click('dialog [value=cancel]');
    await closed();
    assert.ok(await p.locator('#device').isHidden());
  });
  await t.test('Enter confirms the password, a wrong one is reported', async () => {
    await p.locator('#hosts .open').first().click();
    await p.fill('dialog input', 'falsch');
    await p.keyboard.press('Enter');
    await visible('dialog .error');
    assert.match(await p.textContent('dialog .error'), /falsch/);
    await p.fill('dialog input', 'P@ssw0rd');
    await p.keyboard.press('Enter');
    await visible('#device');
  });
  await t.test('Enter confirms the consent code', async () => {
    await p.click('#stage-message button'); // switches the feature on
    await p.waitForFunction(() => document.querySelector('#stage-message button').textContent === 'Code anfordern');
    await p.click('#stage-message button');
    await p.waitForSelector('dialog[open]');
    await p.fill('dialog input', '000000');
    await p.keyboard.press('Enter');
    await visible('dialog .error');
    await p.fill('dialog input', '123456');
    await p.keyboard.press('Enter');
    await visible('#screen');
  });
  await t.test('mouse and keyboard reach the PC', async () => {
    await p.waitForTimeout(500);
    const box = await p.locator('#screen').boundingBox();
    await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await p.waitForTimeout(100);
    await p.mouse.down();
    await p.waitForTimeout(100);
    await p.mouse.up();
    await p.mouse.wheel(0, 120);
    await p.keyboard.type('aZ1');
    await p.waitForTimeout(200);
    const mouse = redirection.input.filter((e) => e[0] === 'mouse');
    assert.ok(Math.abs(mouse[0][1] - 640) < 3 && Math.abs(mouse[0][2] - 360) < 3, `Mitte: ${mouse[0]}`);
    assert.ok(mouse.some((m) => m[3] === 1) && mouse.some((m) => m[3] === 16));
    assert.ok([0x61, 0x7a, 0x31].every((k) => keys().some((e) => e[1] === k)));
    const pixel = await p.evaluate(() => [...document.querySelector('#screen').getContext('2d').getImageData(100, 300, 1, 1).data]);
    assert.ok(pixel[1] > 20, `Bildpunkt ${pixel}`);
  });
  await t.test('all function keys reach the PC, from the keyboard and from the buttons', async () => {
    await p.focus('#screen');
    for (const press of [(n) => p.keyboard.press(`F${n}`), (n) => p.click(`[data-fkey="F${n}"]`)]) {
      const from = keys().length;
      for (let n = 1; n <= 12; n++) await press(n);
      await p.waitForTimeout(400);
      const seen = keys().slice(from);
      for (let n = 1; n <= 12; n++) assert.deepEqual(seen.filter((e) => e[1] === F(n)).map((e) => e[2]), [1, 0], `F${n}`);
    }
  });
  await t.test('types a text with the keyboard layout of the PC', async () => {
    const from = keys().length;
    await p.click('#type-text');
    await p.selectOption('dialog select', 'us');
    await p.fill('dialog textarea', 'zß');
    await p.click('dialog .primary');
    await visible('dialog .error');
    assert.match(await p.textContent('dialog .error'), /ß/);
    assert.equal(keys().length, from);
    await p.selectOption('dialog select', 'de');
    await p.fill('dialog textarea', 'zB@\n');
    await p.click('dialog .primary');
    await closed();
    await p.waitForFunction(() => document.querySelector('#notice').hidden);
    await p.waitForTimeout(200);
    const [shift, altGr, enter] = [0xffe1, 0xffea, 0xff0d];
    assert.deepEqual(keys().slice(from).map((e) => e.slice(1)), [[0x79, 1], [0x79, 0], [shift, 1], [0x42, 1], [0x42, 0], [shift, 0], [altGr, 1], [0x71, 1], [0x71, 0], [altGr, 0], [enter, 1], [enter, 0]]);
  });
  await t.test('a key pressed in the picture stops the typing', async () => {
    await p.click('#type-text');
    assert.equal(await p.inputValue('dialog select'), 'de');
    assert.equal(await p.inputValue('dialog textarea'), '');
    await p.fill('dialog textarea', 'x'.repeat(500));
    await p.click('dialog .primary');
    await closed();
    await p.waitForFunction(() => /von 500/.test(document.querySelector('#notice-text').textContent));
    await p.keyboard.press('Escape');
    await p.waitForTimeout(300);
    const until = keys().length;
    assert.ok(keys().filter((e) => e[1] === 0x78 && e[2]).length < 400);
    assert.equal(keys().filter((e) => e[1] === 0x78).at(-1)[2], 0);
    await p.waitForTimeout(400);
    assert.equal(keys().length, until);
  });
  await t.test('after a restart keys reach the PC without a click into the picture', async () => {
    await p.click('#reset');
    await confirm();
    await p.waitForTimeout(300);
    const from = keys().length;
    await p.keyboard.press('F7');
    await p.waitForTimeout(200);
    assert.deepEqual(keys().slice(from).map((e) => e.slice(1)), [[F(7), 1], [F(7), 0]]);
  });
  await t.test('opens the boot menu by pressing its key until a key is pressed here', async () => {
    const pressed = () => keys().filter((e) => e[1] === F(7) && e[2]).length;
    await p.selectOption('#boot', 'menu');
    await p.selectOption('#menu-key', 'F7');
    const from = pressed();
    await p.click('#reset');
    await confirm();
    await p.waitForTimeout(2500);
    assert.ok(pressed() - from >= 3, `${pressed() - from} mal gedrückt`);
    assert.equal(bootSettings().UseIDER, 'false');
    await p.keyboard.press('ArrowDown');
    await p.waitForTimeout(300);
    const until = pressed();
    await p.waitForTimeout(1200);
    assert.equal(pressed(), until);
    await p.selectOption('#boot', 'menu');
    assert.equal(await p.inputValue('#menu-key'), 'F7');
    await p.selectOption('#boot', 'normal');
  });
  await t.test('installs Memtest86+ in the plugin menu and starts from its image', async () => {
    assert.equal(await p.locator('#boot option:has-text("Memtest86+")').count(), 0);
    await p.click('#plugins');
    await p.click('dialog button:has-text("Installieren")');
    await p.waitForSelector('dialog :text("Version 9.20")');
    await p.keyboard.press('Escape');
    await closed();
    await p.selectOption('#boot', { label: 'Memtest86+ 9.20' });
    await p.click('#reset');
    await confirm();
    await p.waitForFunction(() => document.querySelector('[data-drive=cd] span').textContent.includes('memtest86plus-9.20.iso'));
    await p.waitForTimeout(300);
    assert.deepEqual([bootSettings().UseIDER, bootSettings().IDERBootDevice], ['true', '1']);
  });
  await t.test('says so when the PC does not read the image it should start from', async () => {
    await p.evaluate(() => { const now = Date.now; window.realNow = now; Date.now = () => now() + 120000; });
    await p.waitForFunction(() => document.querySelector('#notice-text').textContent.includes('nicht gelesen'));
    await p.evaluate(() => { Date.now = window.realNow; });
  });
  await t.test('removes the plugin', async () => {
    await p.click('#plugins');
    await p.click('dialog button:has-text("Entfernen")');
    await p.waitForSelector('dialog button:has-text("Installieren")');
    await p.keyboard.press('Escape');
    await closed();
    assert.equal(await p.locator('#boot option:has-text("Memtest86+")').count(), 0);
  });
  await t.test('a held key is released when the page loses the focus', async () => {
    await p.keyboard.down('a');
    await p.evaluate(() => document.activeElement.blur());
    await p.waitForTimeout(100);
    assert.equal(keys().at(-1)[2], 0);
    await p.keyboard.up('a');
  });
  await t.test('an image is attached and read', async () => {
    await p.evaluate((d) => localStorage.setItem('folder', d), images);
    await p.click('[data-drive=cd] button');
    await p.click('.files button:has-text("test.iso")');
    await p.waitForFunction(() => document.querySelector('[data-drive=cd] span').textContent.includes('test.iso'));
    const c = Buffer.alloc(12); c[0] = 0x28; c.writeUInt16BE(500, 7);
    assert.equal((await redirection.host.command(0xb0, c)).data.length, 1024000);
    await p.waitForFunction(() => document.querySelector('[data-drive=cd] span').textContent.includes('(1 MB'));
  });
  await t.test('a folder is attached as CD, but not as floppy', async () => {
    await p.click('[data-drive=floppy] button');
    await p.waitForSelector('.files button:has-text("test.iso")');
    assert.equal(await p.locator('dialog button:has-text("Diesen Ordner")').count(), 0);
    await p.keyboard.press('Escape');
    await closed();
    await p.click('[data-drive=cd] button');
    await p.click('dialog button:has-text("Diesen Ordner als CD einbinden")');
    await p.waitForFunction((n) => document.querySelector('[data-drive=cd] span').textContent.startsWith(n), path.basename(images));
    const c = Buffer.alloc(12); c[0] = 0x28; c.writeUInt32BE(16, 2); c.writeUInt16BE(1, 7);
    assert.equal((await redirection.host.command(0xb0, c)).data.toString('latin1', 1, 6), 'CD001');
  });
  await t.test('the console takes input', async () => {
    await p.click('[data-tab=console]');
    await p.waitForTimeout(600);
    await p.keyboard.type('root\n');
    await p.waitForTimeout(300);
    assert.equal(redirection.serialInput, 'root\r');
  });
  await t.test('restarts from the image with BIOS text on the console', async () => {
    await p.selectOption('#boot', 'cd');
    await p.click('#reset');
    await p.waitForSelector('dialog[open]');
    await p.click('dialog .primary');
    await closed();
    await p.waitForTimeout(300);
    const put = web.calls.filter((x) => x[1] === 'Put').at(-1)[2];
    assert.deepEqual([put.UseIDER, put.IDERBootDevice, put.UseSOL], ['true', '1', 'true']);
  });
  await t.test('the consent code can be switched off while the picture is open', async () => {
    await p.click('[data-tab=info]');
    await p.click('#consent-required');
    await p.waitForSelector('dialog[open]');
    await p.click('dialog .primary');
    await closed();
    await p.waitForFunction(() => !document.querySelector('#consent-required').checked);
    assert.equal(web.state.IPS_OptInService.OptInRequired, '0');
    await p.click('[data-tab=screen]');
    await visible('#screen');
  });
  await t.test('a tall picture fits into the window', async () => {
    redirection.resize(1280, 1024);
    await p.waitForFunction(() => document.querySelector('#screen').height === 1024);
    await p.waitForTimeout(200);
    const [c, s] = await p.evaluate(() => ['#screen', '#stage'].map((q) => document.querySelector(q).getBoundingClientRect().toJSON()));
    assert.ok(c.top >= s.top - 1 && c.bottom <= s.bottom + 1 && c.left >= s.left - 1 && c.right <= s.right + 1);
    assert.ok(Math.abs(c.width / c.height - 1.25) < 0.01);
  });
  await t.test('a lost picture comes back by itself', async () => {
    await p.waitForTimeout(5000);
    redirection.breakPicture();
    await p.waitForSelector('#screen', { state: 'hidden' });
    await visible('#screen');
  });
  await t.test('switches off while picture, console and image are open, and on again', async () => {
    assert.deepEqual([redirection.consoles, redirection.drives], [1, 1]);
    await p.click('#off');
    await p.waitForSelector('dialog[open]');
    await p.click('dialog .primary');
    await power('Ausgeschaltet');
    redirection.failScreens = 2; // as on the real PC, the picture is not ready at once
    await p.click('#on');
    await visible('#screen');
  });
  await t.test('stays connected over a reload', async () => {
    await p.click('#detach');
    await p.waitForFunction(() => document.querySelector('[data-drive=cd] span').textContent === 'leer');
    await p.reload();
    await visible('#device');
  });
  await t.test('quits the program', async () => {
    await p.click('#quit');
    await p.waitForSelector('dialog[open]');
    await p.click('dialog .primary');
    await p.waitForFunction(() => document.body.textContent.includes('Das Programm ist beendet.'));
    await p.waitForTimeout(500);
    await assert.rejects(fetch(app.url));
  });
  assert.deepEqual(broken, []);
});
