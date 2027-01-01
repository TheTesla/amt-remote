import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDrives, openImage } from '../src/drives.js';
import { startRedirection } from '../sim/redirection.js';
import { DriveHost } from '../sim/drives.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drives-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
function image(name, size, sparse = false) {
  const file = path.join(dir, name);
  if (sparse) { fs.writeFileSync(file, ''); fs.truncateSync(file, size); } else fs.writeFileSync(file, Buffer.from(Uint8Array.from({ length: size }, (_, i) => i * 31 + (i >> 9))));
  return file;
}
const CD = 0xb0; const FLOPPY = 0xa0;

async function setup(t, { cd, floppy, start, keepAlive, sim = {} }) {
  let host;
  const hostReady = new Promise((resolve) => {
    sim.onDrive = (r, send, socket) => { host = new DriveHost(r, send, socket, sim.drive); resolve(host); return host.run(); };
  });
  const d = await startRedirection(sim);
  const drives = await openDrives({ host: '127.0.0.1', port: d.port, user: 'admin', password: 'P@ssw0rd', keepAlive }, { cd, floppy, start });
  t.after(async () => { drives.close(); await d.close(); });
  await hostReady;
  return { d, drives, host };
}
const cdb = (...b) => Buffer.from([...b, ...Array(12 - b.length).fill(0)]);
const read10 = (lba, n) => { const c = cdb(0x28); c.writeUInt32BE(lba, 2); c.writeUInt16BE(n, 7); return c; };

test('attaches right away, or at the next start when asked', async (t) => {
  const cd = image('a.iso', 4096);
  const now = await setup(t, { cd });
  assert.equal(now.host.startMode, 0x19);
  const later = await setup(t, { cd, start: 'reboot' });
  assert.equal(later.host.startMode, 0x09);
});

test('reports ready with a medium and "no medium" without', async (t) => {
  const { host } = await setup(t, { cd: image('a.iso', 4096) });
  assert.deepEqual(await host.command(CD, cdb(0)), { ok: true, data: Buffer.alloc(0) });
  assert.deepEqual(await host.command(FLOPPY, cdb(0)), { ok: false, sense: [0x02, 0x3a, 0x00] });
});

test('reports the capacity of both drives', async (t) => {
  const { host } = await setup(t, { cd: image('a.iso', 20480), floppy: image('f.img', 1474560) });
  assert.deepEqual([...(await host.command(CD, cdb(0x25))).data], [0, 0, 0, 9, 0, 0, 8, 0]);
  assert.deepEqual([...(await host.command(FLOPPY, cdb(0x25))).data], [0, 0, 0x0b, 0x3f, 0, 0, 2, 0]);
});

for (const dma of [false, true]) {
  test(`reads exactly the requested sectors (${dma ? 'DMA' : 'PIO'}) in chunks the device accepts`, async (t) => {
    const cd = image('big.iso', 2048 * 64);
    const { host, drives } = await setup(t, { cd, sim: { drive: { readBuffer: 4096 } } });
    const { ok, data, chunks } = await host.command(CD, read10(3, 33), dma);
    assert.ok(ok);
    assert.ok(data.equals(fs.readFileSync(cd).subarray(3 * 2048, 36 * 2048)));
    assert.ok(Math.max(...chunks) <= 4096);
    assert.equal(drives.stats.cd.bytesRead, 33 * 2048);
  });
}

test('reads beyond 4 GB in large images', async (t) => {
  const cd = image('dvd.iso', 5 * 2 ** 30, true);
  const fd = fs.openSync(cd, 'r+'); fs.writeSync(fd, 'HINTEN', 2_300_000 * 2048); fs.closeSync(fd);
  const { host } = await setup(t, { cd });
  const { data } = await host.command(CD, read10(2_300_000, 1));
  assert.equal(data.subarray(0, 6).toString(), 'HINTEN');
});

test('pads an image that ends in the middle of a sector', async (t) => {
  const { host } = await setup(t, { cd: image('odd.iso', 2048 + 512) });
  const { data } = await host.command(CD, read10(1, 1));
  assert.equal(data.length, 2048);
  assert.ok(data.subarray(512).every((b) => b === 0));
});

test('reading past the end is an error, and the drive keeps working', async (t) => {
  const { host } = await setup(t, { cd: image('a.iso', 4096) });
  assert.deepEqual((await host.command(CD, read10(1, 2))).sense, [0x05, 0x21, 0x00]);
  assert.equal((await host.command(CD, read10(0, 2))).data.length, 4096);
});

test('writing is refused as write protected', async (t) => {
  const floppy = image('f.img', 1474560);
  const before = fs.readFileSync(floppy);
  const { host } = await setup(t, { floppy });
  const w = read10(0, 1); w[0] = 0x2a;
  assert.deepEqual((await host.command(FLOPPY, w)).sense, [0x07, 0x27, 0x00]);
  assert.ok(fs.readFileSync(floppy).equals(before));
});

test('answers never exceed the length the host asked for', async (t) => {
  const { host } = await setup(t, { cd: image('a.iso', 4096), floppy: image('f.img', 1474560) });
  const len = (op, n, extra = {}) => { const c = cdb(op); c.writeUInt16BE(n, 7); for (const [i, v] of Object.entries(extra)) c[i] = v; return c; };
  for (const [dev, c] of [[CD, len(0x43, 12)], [CD, len(0x46, 8)], [CD, len(0x5a, 8, { 2: 0x3f })], [FLOPPY, len(0x5a, 8, { 2: 0x3f })], [FLOPPY, len(0x23, 8)], [CD, len(0x4a, 4, { 1: 1, 4: 0x10 })]]) {
    const r = await host.command(dev, c);
    assert.ok(r.ok && r.data.length <= c.readUInt16BE(7), `0x${c[0].toString(16)}`);
  }
});

test('describes a data disc in the table of contents', async (t) => {
  const { host } = await setup(t, { cd: image('a.iso', 20480) });
  const c = cdb(0x43); c.writeUInt16BE(20, 7);
  const { data } = await host.command(CD, c);
  assert.deepEqual([...data], [0, 18, 1, 1, 0, 0x14, 1, 0, 0, 0, 0, 0, 0, 0x14, 0xaa, 0, 0, 0, 0, 10]);
});

test('unknown commands are refused, not fatal', async (t) => {
  const { host } = await setup(t, { cd: image('a.iso', 4096) });
  assert.deepEqual((await host.command(CD, cdb(0xee))).sense, [0x05, 0x20, 0x00]);
  assert.ok((await host.command(CD, cdb(0))).ok);
});

test('answers pings, and acknowledges a reset after dropping unfinished reads', async (t) => {
  const { host } = await setup(t, { cd: image('big.iso', 2048 * 2000) });
  host.ping();
  await host.expect(0x45);
  host.fire(CD, read10(0, 2000));
  host.reset();
  await host.expect(0x47);
  assert.ok((await host.command(CD, cdb(0))).ok); // no stray data after the acknowledgement
});

// Seen on a real AMT 9.1.1: without traffic the device ends the session after the 30 s receive timeout.
test('keeps an idle session alive', async (t) => {
  const { drives, host } = await setup(t, { cd: image('a.iso', 4096), keepAlive: 30, sim: { drive: { idleLimit: 120 } } });
  let closed = false;
  drives.on('close', () => { closed = true; });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(closed, false);
  assert.ok((await host.command(CD, cdb(0))).ok);
});

test('end of the session is reported once, with a reason', async (t) => {
  const { d, drives } = await setup(t, { cd: image('a.iso', 4096) });
  const reasons = [];
  drives.on('close', (e) => reasons.push(e?.code));
  d.dropAll();
  await new Promise((r) => setTimeout(r, 50));
  drives.close();
  assert.deepEqual(reasons, ['CONNECTION']);
});

test('refuses missing files, empty images and folders as floppy before contacting the device', async () => {
  for (const file of [path.join(dir, 'fehlt.iso'), image('leer.iso', 0)]) await assert.rejects(openImage(file, CD), { code: 'IMAGE' });
  await assert.rejects(openImage(dir, FLOPPY), { code: 'IMAGE', message: /keine Datei/ });
  await assert.rejects(openDrives({ host: '127.0.0.1', port: 1, user: 'a', password: 'b' }, {}), { code: 'IMAGE' });
});
