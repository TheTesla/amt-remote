import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openFolder } from '../src/iso.js';
import { readIso } from '../sim/iso.js';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-'));
test.after(() => fs.rmSync(base, { recursive: true, force: true }));
let count = 0;
function folder(files) {
  const dir = path.join(base, `Treiber ${++count}`);
  fs.mkdirSync(dir);
  for (const [name, content] of Object.entries(files)) {
    const f = path.join(dir, name);
    fs.mkdirSync(content === null ? f : path.dirname(f), { recursive: true });
    if (content !== null) fs.writeFileSync(f, content);
  }
  return dir;
}
const bytes = (n) => Buffer.from(Uint8Array.from({ length: n }, (_, i) => i * 31 + (i >> 8)));
async function whole(dir) {
  const image = await openFolder(dir);
  const b = Buffer.alloc(image.size);
  await image.read(b, 0);
  return { image, b };
}
const files = {
  'Lies mich.txt': 'Hallo', '.versteckt': 'x', 'leer.dat': '', 'Netz/Größe übers Netz.inf': bytes(5000), 'Netz/tief/noch tiefer/a.b.c': bytes(2048),
  'langer name 1.txt': '1', 'langer name 2.txt': '2', 'Leerer Ordner': null, 'a_b': 'unten', 'a:b': 'oben',
};

test('a folder becomes a CD with its long names', async () => {
  const { b } = await whole(folder(files));
  const { label, found } = readIso(b);
  assert.match(label, /^Treiber \d+$/);
  const expected = { ...files, Netz: null, 'Netz/tief': null, 'Netz/tief/noch tiefer': null, 'a_b~1': 'oben' };
  delete expected['a:b']; // a colon is not allowed on a CD
  assert.deepEqual(Object.keys(found).sort(), Object.keys(expected).sort());
  for (const [name, content] of Object.entries(expected)) assert.ok(content === null ? found[name] === null : found[name].equals(Buffer.from(content)), name);
});

test('the same files have short names for old systems', async () => {
  const { found } = readIso((await whole(folder(files))).b, { joliet: false });
  assert.deepEqual(Object.keys(found).sort(), ['A_B.', 'A_B_1.', 'LANGER_1.TXT', 'LANGER_N.TXT', 'LEER.DAT', 'LEERER_O', 'LIES_MIC.TXT', 'NETZ', 'NETZ/GR__E__B.INF', 'NETZ/TIEF', 'NETZ/TIEF/NOCH_TIE', 'NETZ/TIEF/NOCH_TIE/A_B.C', '_VERSTEC.'].sort());
  assert.equal(found['LANGER_N.TXT'].toString(), '1');
});

test('large folders work, and every position can be read', async () => {
  const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`ordner/Datei mit langem Namen ${i}.bin`, bytes(i * 7)]));
  const { image, b } = await whole(folder(many));
  const { found } = readIso(b);
  for (const [name, content] of Object.entries(many)) assert.ok(found[name].equals(content), name);
  assert.equal(Object.keys(readIso(b, { joliet: false }).found).length, 301);
  for (let at = 0; at < b.length; at += 6144) {
    const part = Buffer.alloc(Math.min(8192, b.length - at));
    await image.read(part, at);
    assert.ok(part.equals(b.subarray(at, at + part.length)), `ab ${at}`);
  }
});

test('links to files are followed, links to folders and pipes are left out', async () => {
  const dir = folder({ 'echt.txt': 'ja' });
  fs.symlinkSync('echt.txt', path.join(dir, 'zeiger.txt'));
  fs.symlinkSync('..', path.join(dir, 'kreis'));
  fs.symlinkSync('fehlt', path.join(dir, 'kaputt'));
  spawnSync('mkfifo', [path.join(dir, 'rohr')]);
  const { found } = readIso((await whole(dir)).b);
  assert.deepEqual(Object.keys(found).sort(), ['echt.txt', 'zeiger.txt']);
  assert.equal(found['zeiger.txt'].toString(), 'ja');
});

test('what does not fit on a CD is refused by name', async () => {
  const big = folder({ 'gross.bin': '' });
  fs.truncateSync(path.join(big, 'gross.bin'), 2 ** 32);
  await assert.rejects(openFolder(big), { code: 'IMAGE', message: /gross\.bin.*4 GB/ });
  await assert.rejects(openFolder(folder({ [`${'n'.repeat(104)}`]: 'x' })), { code: 'IMAGE', message: /nnn.*103 Zeichen/ });
  await assert.rejects(openFolder(path.join(base, 'fehlt')), { code: 'IMAGE' });
  const many = folder({});
  for (let i = 0; i <= 20000; i++) fs.writeFileSync(path.join(many, `${i}`), '');
  await assert.rejects(openFolder(many), { code: 'IMAGE', message: /20\.000/ });
});

test('a file that shrinks or vanishes meanwhile gives a read error instead of wrong data', async () => {
  const dir = folder({ 'a.bin': bytes(9000), 'b.bin': bytes(9000) });
  const image = await openFolder(dir);
  fs.truncateSync(path.join(dir, 'a.bin'), 100);
  fs.rmSync(path.join(dir, 'b.bin'));
  await assert.rejects(image.read(Buffer.alloc(8192), image.size - 20480));
  await assert.rejects(image.read(Buffer.alloc(8192), image.size - 8192));
  await image.close();
});

const has = (tool, ...args) => !spawnSync(tool, args).error;
test('7-Zip unpacks the same files', { skip: !has('7z') && '7z fehlt' }, async () => {
  const dir = folder(files);
  const iso = path.join(base, 'x.iso');
  fs.writeFileSync(iso, (await whole(dir)).b);
  const out = path.join(base, 'aus');
  const r = spawnSync('7z', ['x', '-y', `-o${out}`, iso], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const name of ['Lies mich.txt', 'leer.dat', 'Netz/Größe übers Netz.inf', 'Netz/tief/noch tiefer/a.b.c', 'a_b~1']) {
    const original = fs.readFileSync(path.join(dir, name === 'a_b~1' ? 'a:b' : name));
    assert.ok(fs.readFileSync(path.join(out, name)).equals(original), name);
  }
});
