// Device behaviour seen through the local server, so every implementation can be checked alike.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../sim/backend.js';
import { startWsman } from '../sim/wsman.js';
import { startRedirection } from '../sim/redirection.js';
import { DriveHost } from '../sim/drives.js';
import { makeCertificate } from '../sim/certificate.js';
import { startMemtestSite } from '../sim/memtest.js';
import { readIso } from '../sim/iso.js';
import { openFolder } from '../src/iso.js';

const CD = 0xb0; const FLOPPY = 0xa0;
async function setup(t, { tls, drive, chunk, pluginSource, version } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conf-'));
  const web = await startWsman({ tls });
  if (version) web.state.CIM_SoftwareIdentity.find((x) => x.InstanceID === 'AMT').VersionString = version;
  const redir = await startRedirection({ tls, chunk, onDrive: (r, s, sock) => { redir.host = new DriveHost(r, s, sock, drive); return redir.host.run(); } });
  const app = await startServer({ port: 0, file: path.join(dir, 'hosts.json'), pluginSource, ports: () => ({ web: web.port, redirection: redir.port }) });
  t.after(async () => { await app.close(); await web.close(); await redir.close(); fs.rmSync(dir, { recursive: true }); });
  const cookie = (await fetch(app.url, { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
  const api = async (method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${app.port}/api${url}`, { method, headers: { cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const host = (await api('POST', '/hosts', { name: 'x', address: '127.0.0.1', user: 'admin', tls: !!tls })).body;
  let r = await api('POST', '/sessions', { hostId: host.id, password: 'P@ssw0rd' });
  if (r.status === 409) r = await api('POST', '/sessions', { hostId: host.id, password: 'P@ssw0rd', trust: r.body.error.fingerprint });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const image = (name, size, fill = (b) => b.forEach((_, i) => { b[i] = i * 31 + (i >> 9); })) => { const b = Buffer.alloc(size); fill(b); const f = path.join(dir, name); fs.writeFileSync(f, b); return f; };
  return { web, redir, api, at: `/sessions/${r.body.id}`, image, dir, app, cookie, id: r.body.id };
}
const cdb = (...b) => Buffer.from([...b, ...Array(12 - b.length).fill(0)]);
const read10 = (lba, n) => { const c = cdb(0x28); c.writeUInt32BE(lba, 2); c.writeUInt16BE(n, 7); return c; };

for (const version of ['TLSv1', 'TLSv1.1', 'TLSv1.2']) {
  test(`works over ${version} with old ciphers`, async (t) => {
    const s = await setup(t, { tls: { ...makeCertificate(), minVersion: version, maxVersion: version, ciphers: 'AES128-SHA:@SECLEVEL=0' } });
    assert.equal((await s.api('POST', `${s.at}/drives`, { cd: s.image('a.iso', 4096) })).status, 200);
  });
}

test('logs in and reads correctly when the network delivers single bytes', async (t) => {
  const s = await setup(t, { chunk: 1 });
  const cd = s.image('a.iso', 2048 * 20);
  await s.api('POST', `${s.at}/drives`, { cd });
  const r = await s.redir.host.command(CD, read10(2, 10));
  assert.ok(r.data.equals(fs.readFileSync(cd).subarray(4096, 4096 + 20480)));
});

for (const dma of [false, true]) test(`drives: exact sectors, device-sized chunks, ${dma ? 'DMA' : 'PIO'}`, async (t) => {
  const s = await setup(t, { drive: { readBuffer: 4096 } });
  const cd = s.image('a.iso', 2048 * 64);
  await s.api('POST', `${s.at}/drives`, { cd });
  const r = await s.redir.host.command(CD, read10(3, 33), dma);
  assert.ok(r.data.equals(fs.readFileSync(cd).subarray(3 * 2048, 36 * 2048)));
  assert.ok(Math.max(...r.chunks) <= 4096);
});

test('drives: beyond 4 GB', async (t) => {
  const s = await setup(t);
  const cd = path.join(s.dir, 'gross.iso');
  const fd = fs.openSync(cd, 'w'); fs.ftruncateSync(fd, 5 * 2 ** 30); fs.writeSync(fd, 'HINTEN', 2_300_000 * 2048); fs.closeSync(fd);
  await s.api('POST', `${s.at}/drives`, { cd });
  assert.equal((await s.redir.host.command(CD, read10(2_300_000, 1))).data.subarray(0, 6).toString(), 'HINTEN');
});

test('drives: errors are precise and not fatal', async (t) => {
  const s = await setup(t);
  await s.api('POST', `${s.at}/drives`, { floppy: s.image('f.img', 1474560) });
  const { host } = s.redir;
  const w = read10(0, 1); w[0] = 0x2a;
  assert.deepEqual((await host.command(CD, cdb(0))).sense, [2, 0x3a, 0]);
  assert.deepEqual((await host.command(FLOPPY, w)).sense, [7, 0x27, 0]);
  assert.deepEqual((await host.command(FLOPPY, read10(2879, 2))).sense, [5, 0x21, 0]);
  assert.deepEqual((await host.command(FLOPPY, cdb(0xee))).sense, [5, 0x20, 0]);
  assert.deepEqual([...(await host.command(FLOPPY, cdb(0x25))).data], [0, 0, 0x0b, 0x3f, 0, 0, 2, 0]);
});

// The drives appear over IDE up to AMT 10 and over USB from AMT 11 on, which changes some answers.
for (const [version, usb] of [['9.1.1', false], ['10.0.55', false], ['11.8.50', true], ['16.1.25', true]]) for (const empty of [false, true]) test(`drives: AMT ${version} gets the answers of the reference${empty ? ' for an empty drive' : ''}`, async (t) => {
  const s = await setup(t, { version });
  const full = { cd: s.image('a.iso', 20480), floppy: s.image('f.img', 1474560) };
  const { atapi } = await import('../src/atapi.js');
  const len = (op, n, extra = {}) => { const c = cdb(op); c.writeUInt16BE(n, 7); for (const [i, v] of Object.entries(extra)) c[i] = v; return c; };
  const pages = [1, 3, 5, 8, 0x0b, 0x1a, 0x1d, 0x2a, 0x3f, 0x11].map((p) => len(0x5a, 200, { 2: p }));
  const all = [...pages, len(0x5a, 9, { 2: 0x3f }), len(0x43, 804), len(0x43, 804, { 1: 2 }), len(0x43, 12, { 2: 1 }), len(0x43, 20, { 2: 5 }), len(0x46, 512), len(0x46, 30, { 1: 2, 3: 3 }), len(0x46, 0),
    len(0x23, 252), len(0x4a, 8, { 1: 1, 4: 0x10 }), len(0x4a, 8, { 1: 1 }), len(0x4a, 8), len(0x51, 34), len(0x52, 36), cdb(0), cdb(0x25), len(0x28, 1), cdb(0x1a, 0, 0x3f, 0, 192), cdb(0x1a), cdb(0x1b), cdb(0x1e), cdb(0xac), cdb(0x08, 0, 0, 1, 1)];
  for (const [device, sectors, other] of [[CD, 10, 'floppy'], [FLOPPY, 2880, 'cd']]) {
    await s.api('POST', `${s.at}/drives`, empty ? { [other]: full[other] } : full);
    for (const c of all) {
      const want = atapi(device, c, empty ? 0 : sectors, usb);
      const got = await s.redir.host.command(device, c);
      const label = `${device === CD ? 'CD' : 'FD'} ${c.toString('hex')}`;
      if (want.kind === 'error') assert.deepEqual(got.sense, [want.sense, want.asc, want.asq], label);
      else if (want.kind === 'data') assert.equal(got.data.toString('hex'), want.data.toString('hex'), label);
      else assert.ok(got.ok, label);
    }
  }
});

test('drives: a folder appears as CD with the same bytes in every implementation', async (t) => {
  const s = await setup(t);
  const dir = path.join(s.dir, 'Meine Treiber');
  const files = { 'Lies mich.txt': 'Hallo', 'Netz/Größe übers Netz.inf': 'x'.repeat(5000), 'Netz/tief/a.b.c': 'y'.repeat(2048), 'leer.dat': '', 'a:b': '1', a_b: '2', 'a_b~1': '3', '😀.txt': '4', 'Zz 1.txt': '5', 'zz 2.txt': '6' };
  for (let i = 0; i < 150; i++) files[`viele/Datei mit langem Namen ${i}.bin`] = `${i}`.repeat(i * 9);
  for (const [name, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), content); fs.utimesSync(path.join(dir, name), 1e9, 1.7e9 + content.length); }
  fs.symlinkSync('..', path.join(dir, 'kreis'));
  fs.symlinkSync('leer.dat', path.join(dir, 'zeiger'));
  const r = await s.api('POST', `${s.at}/drives`, { cd: dir });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.cd.name, 'Meine Treiber');
  const reference = await openFolder(dir);
  assert.equal(r.body.cd.size, reference.size);
  const parts = [];
  for (let at = 0; at < reference.size / 2048; at += 33) parts.push((await s.redir.host.command(CD, read10(at, Math.min(33, reference.size / 2048 - at)))).data);
  const got = Buffer.concat(parts);
  const { found } = readIso(got);
  for (const [name, content] of Object.entries(files)) if (name !== 'a:b') assert.equal(found[name].toString(), content, name);
  assert.equal(found['a_b~2'].toString(), '1');
  const want = Buffer.alloc(reference.size);
  await reference.read(want, 0);
  const at = want.findIndex((x, i) => x !== got[i]);
  assert.equal(at, -1, `Abweichung ab ${at}`);
  fs.truncateSync(path.join(dir, 'Netz/Größe übers Netz.inf'), 10); // changed meanwhile: an error, not wrong data
  const start = got.indexOf('x'.repeat(2048)) / 2048;
  assert.deepEqual((await s.redir.host.command(CD, read10(start, 1))).sense, [3, 0x11, 0]);
  assert.equal((await s.redir.host.command(CD, read10(16, 1))).ok, true);
});

test('drives: a folder that does not fit on a CD is refused with the reason', async (t) => {
  const s = await setup(t);
  const make = (name, f) => { const d = path.join(s.dir, name); fs.mkdirSync(d); f(d); return d; };
  const big = make('gross', (d) => { fs.writeFileSync(path.join(d, 'film.bin'), ''); fs.truncateSync(path.join(d, 'film.bin'), 2 ** 32); });
  const long = make('lang', (d) => fs.writeFileSync(path.join(d, 'n'.repeat(104)), ''));
  const many = make('viele', (d) => { for (let i = 0; i <= 20000; i++) fs.writeFileSync(path.join(d, `${i}`), ''); });
  for (const [cd, reason] of [[big, /film\.bin.*4 GB/], [long, /nnn.*103 Zeichen/], [many, /20\.000/]]) {
    const r = await s.api('POST', `${s.at}/drives`, { cd });
    assert.deepEqual([r.status, r.body.error.code], [400, 'IMAGE']);
    assert.match(r.body.error.message, reason);
  }
  assert.match((await s.api('POST', `${s.at}/drives`, { floppy: many })).body.error.message, /keine Datei/);
});

test('drives: a reset drops unfinished reads, pings are answered', async (t) => {
  const s = await setup(t);
  await s.api('POST', `${s.at}/drives`, { cd: s.image('a.iso', 2048 * 2000) });
  const { host } = s.redir;
  host.ping();
  await host.expect(0x45);
  host.fire(CD, read10(0, 2000));
  host.reset();
  await host.expect(0x47);
  assert.ok((await host.command(CD, cdb(0))).ok);
});

test('drives: idle sessions survive the receive timeout of the device', async (t) => {
  const s = await setup(t, { drive: { idleLimit: 10000 } });
  await s.api('POST', `${s.at}/drives`, { cd: s.image('a.iso', 4096) });
  await new Promise((r) => setTimeout(r, 11000));
  assert.equal((await s.api('GET', `${s.at}/drives`)).body.attached, true);
});

test('drives: when the device ends the session, the reason is shown', async (t) => {
  const s = await setup(t);
  await s.api('POST', `${s.at}/drives`, { cd: s.image('a.iso', 4096) });
  s.redir.dropAll();
  await new Promise((r) => setTimeout(r, 200));
  const { body } = await s.api('GET', `${s.at}/drives`);
  assert.equal(body.attached, false);
  assert.match(body.error, /beendet/);
});

test('boot options and power follow the order the device needs', async (t) => {
  const s = await setup(t);
  await s.api('POST', `${s.at}/drives`, { cd: s.image('a.iso', 4096) });
  Object.assign(s.web.state.AMT_BootSettingData, { BIOSSetup: 'true', LockKeyboard: 'true' });
  assert.equal((await s.api('POST', `${s.at}/power`, { action: 'reset', boot: 'cd', serial: true })).status, 200);
  assert.deepEqual(s.web.calls.map(([c, m]) => `${c}.${m}`), ['CIM_BootConfigSetting.ChangeBootOrder', 'AMT_BootSettingData.Put', 'CIM_BootService.SetBootConfigRole', 'CIM_PowerManagementService.RequestPowerStateChange']);
  const put = s.web.calls[1][2];
  assert.deepEqual([put.UseIDER, put.IDERBootDevice, put.UseSOL, put.BIOSSetup, put.LockKeyboard, put.OwningEntity], ['true', '1', 'true', 'false', 'false', 'Intel(r) AMT']);
  assert.equal(s.web.calls[2][2].BootConfigSetting.ReferenceParameters.SelectorSet.Selector, 'Intel(r) AMT: Boot Configuration 0');
  assert.equal(s.web.calls[3][2].PowerState, '10');
  assert.equal((await s.api('POST', `${s.at}/power`, { action: 'explode' })).status, 400);
});

test('hardware and log have the agreed form', async (t) => {
  const s = await setup(t);
  const h = (await s.api('GET', `${s.at}/hardware`)).body;
  assert.deepEqual(h.processors, [{ name: 'Intel(R) Core(TM) i7-4770 CPU @ 3.40GHz', maxMhz: 3900 }]);
  assert.deepEqual(h.disks, [{ model: 'SIM SSD 512GB', bytes: 512110190000 }]);
  assert.deepEqual(h.memory[0], { slot: 'P0_Node0_Channel0_Dimm0', bytes: 8589934592, vendor: 'Samsung', part: 'M391B1G73BH0-YK0' });
  assert.deepEqual(h.bios, { vendor: 'American Megatrends Inc.', version: '2.2a', date: '2015-04-13' });
  assert.deepEqual(h.board, { vendor: 'Simulator', model: 'Q87-SIM', version: '1.01', serial: 'SIM-0002' });
  const log = (await s.api('GET', `${s.at}/log`)).body;
  assert.deepEqual(log.map((e) => [e.time, e.severity, e.text]), [['2026-01-01 00:02:00', 'info', 'Laufwerksumleitung gestartet'], ['2026-01-01 00:01:00', 'critical', 'Kein Arbeitsspeicher eingebaut'], ['2026-01-01 00:00:00', 'info', 'Betriebssystem wird gestartet']]);
});

test('login survives expired nonces; a wrong consent code is explained', async (t) => {
  const s = await setup(t);
  s.web.expireNonces();
  assert.equal((await s.api('GET', s.at)).status, 200);
  await s.api('POST', `${s.at}/consent`, { step: 'request' });
  assert.equal((await s.api('POST', `${s.at}/consent`, { step: 'submit', code: '999999' })).body.error.code, 'CONSENT_WRONG');
  assert.equal((await s.api('POST', `${s.at}/consent`, { step: 'submit', code: 'abc' })).body.error.code, 'INPUT');
  assert.equal(s.web.failedLogins, 0);
});

test('log entries of the same second keep the order of the device, newest first', async (t) => {
  const s = await setup(t);
  // Recorded from real AMT 9.1.1: one second of a start, newest record first.
  const record = (stage) => { const b = Buffer.alloc(21); b.writeUInt32LE(1798802298, 0); b.set([0xff, 15, 111, 2, 104, 16, 255, 34, 0, 0x40, stage], 4); return b.toString('base64'); };
  s.web.state.log = [8, 7, 7, 0x19, 3].map(record);
  assert.deepEqual((await s.api('GET', `${s.at}/log`)).body.map((e) => e.text), ['Erweiterungs-BIOS wird gestartet', 'PCI wird eingerichtet', 'PCI wird eingerichtet', 'Prozessor wird gestartet', 'Weitere Prozessoren werden gestartet']);
});

test('console: waits until the device has opened it, even when that takes a while', async (t) => {
  const s = await setup(t);
  s.redir.serialDelay = 300;
  const ws = new WebSocket(`ws://127.0.0.1:${s.app.port}/ws/serial?session=${s.id}`, { headers: { cookie: s.cookie, origin: `http://127.0.0.1:${s.app.port}` } });
  let shown = '';
  ws.on('message', (d) => { shown += d; });
  await new Promise((r) => ws.on('open', r));
  ws.send(Buffer.from('ls\r')); // typed too early
  await new Promise((r) => setTimeout(r, 900));
  ws.close();
  assert.match(shown, /login: /);
  assert.equal(s.redir.serialInput, 'ls\r');
});

test('the consent code can be switched off and on again, for PCs nobody sits at', async (t) => {
  const s = await setup(t);
  const state = async () => (await s.api('GET', s.at)).body.status.consent;
  assert.deepEqual(await state(), { policy: 'screen', granted: false, waiting: false, changeable: true });
  const off = await s.api('POST', `${s.at}/consent`, { step: 'policy', required: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.consent.policy, 'none');
  const [cls, method, sent] = s.web.calls.at(-1);
  assert.deepEqual([cls, method, sent.OptInRequired, sent.CanModifyOptInPolicy, sent.OptInCodeTimeout], ['IPS_OptInService', 'Put', '0', '1', '120']);
  assert.equal((await s.api('POST', `${s.at}/consent`, { step: 'policy', required: true })).body.consent.policy, 'screen');
  assert.equal((await s.api('POST', `${s.at}/consent`, { step: 'policy' })).status, 400);
});

test('a PC that forbids changing the consent policy is left alone', async (t) => {
  const s = await setup(t);
  s.web.state.IPS_OptInService.CanModifyOptInPolicy = '0';
  assert.equal((await s.api('GET', s.at)).body.status.consent.changeable, false);
  const r = await s.api('POST', `${s.at}/consent`, { step: 'policy', required: false });
  assert.equal(r.body.error.code, 'CONSENT_LOCKED');
  assert.ok(!s.web.calls.some(([, m]) => m === 'Put'));
});

test('the PC cannot be switched off while the picture is open; once it closes, it can', async (t) => {
  const s = await setup(t);
  let open = true;
  s.web.screenOpen = () => open;
  const r = await s.api('POST', `${s.at}/power`, { action: 'off' });
  assert.equal(r.body.error?.code, 'POWER_BUSY');
  assert.equal((await s.api('POST', `${s.at}/power`, { action: 'reset' })).status, 200);
  setTimeout(() => { open = false; }, 400);
  assert.equal((await s.api('POST', `${s.at}/power`, { action: 'off' })).body.power, 'off');
});

test('switching off works with an image attached, which is there again afterwards', async (t) => {
  const s = await setup(t);
  const cd = path.join(s.dir, 'boot.iso');
  fs.writeFileSync(cd, Buffer.alloc(4096));
  s.web.drivesOpen = () => s.redir.drives > 0;
  await s.api('POST', `${s.at}/drives`, { cd });
  assert.equal((await s.api('POST', `${s.at}/power`, { action: 'off' })).body.power, 'off');
  assert.equal((await s.api('GET', `${s.at}/drives`)).body.cd?.name, 'boot.iso');
  assert.equal(s.redir.drives, 1);
  assert.equal((await s.api('POST', `${s.at}/power`, { action: 'on', boot: 'cd' })).status, 200);
});

test('the consent policy cannot change while the picture is open; once it closes, it can', async (t) => {
  const s = await setup(t);
  let open = true;
  s.web.screenOpen = () => open;
  const r = await s.api('POST', `${s.at}/consent`, { step: 'policy', required: false });
  assert.equal(r.body.error.code, 'CONSENT_BUSY');
  setTimeout(() => { open = false; }, 400); // the device needs a moment to notice the end
  assert.equal((await s.api('POST', `${s.at}/consent`, { step: 'policy', required: false })).body.consent.policy, 'none');
});

test('quits when the page asks for it, but not without the key', async (t) => {
  const s = await setup(t);
  const quit = (headers) => fetch(`http://127.0.0.1:${s.app.port}/api/quit`, { method: 'POST', headers });
  assert.equal((await quit({})).status, 401);
  assert.equal((await quit({ cookie: s.cookie })).status, 200);
  for (const end = Date.now() + 3000; Date.now() < end;) {
    if (!await quit({}).catch(() => null)) return;
    await new Promise((r) => { setTimeout(r, 50); });
  }
  assert.fail('läuft noch');
});

test('the Memtest86+ plugin installs the newest version, updates and uninstalls it', async (t) => {
  const old = Buffer.alloc(40960, 1); const iso = Buffer.alloc(61440, 2);
  const site = await startMemtestSite({ '9.9': old, '8.10': old });
  t.after(site.close);
  const s = await setup(t, { pluginSource: site.url });
  const list = async () => (await s.api('GET', '/plugins')).body;
  assert.deepEqual((await list()).map((p) => [p.id, p.name, p.installed]), [['memtest86plus', 'Memtest86+', null]]);
  const first = (await s.api('POST', '/plugins/memtest86plus')).body.installed;
  assert.equal(first.version, '9.9');
  site.versions['9.20'] = iso;
  const { installed } = (await s.api('POST', '/plugins/memtest86plus')).body;
  assert.deepEqual([installed.version, installed.size], ['9.20', iso.length]);
  assert.ok(fs.readFileSync(installed.image).equals(iso));
  assert.ok(!fs.existsSync(first.image), 'the old version is gone');
  assert.deepEqual((await list())[0].installed, installed);
  assert.equal((await s.api('POST', `${s.at}/drives`, { cd: installed.image })).body.cd.size, iso.length);
  assert.equal((await s.api('DELETE', '/plugins/memtest86plus')).body.installed, null);
  assert.ok(!fs.existsSync(installed.image));
  assert.equal((await s.api('POST', '/plugins/unknown')).status, 404);
});

test('a damaged plugin download is refused and the installed version stays', async (t) => {
  const site = await startMemtestSite({ '9.10': Buffer.alloc(40960, 1) });
  t.after(site.close);
  const s = await setup(t, { pluginSource: site.url });
  const { installed } = (await s.api('POST', '/plugins/memtest86plus')).body;
  Object.assign(site, { damaged: true, versions: { '9.20': Buffer.alloc(40960, 2) } });
  const r = await s.api('POST', '/plugins/memtest86plus');
  assert.deepEqual([r.status, r.body.error.code], [502, 'PLUGIN']);
  assert.match(r.body.error.message, /Prüfsumme/);
  assert.deepEqual((await s.api('GET', '/plugins')).body[0].installed, installed);
});
