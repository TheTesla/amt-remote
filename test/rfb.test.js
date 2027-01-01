import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { RfbClient, Inflater, keysymFor } from '../public/rfb.js';
import { openRedirection } from '../src/redirection.js';
import { startRedirection } from '../sim/redirection.js';

const be16 = (n) => [n >> 8 & 255, n & 255];
const be32 = (n) => [n >>> 24, n >> 16 & 255, n >> 8 & 255, n & 255];
const stored = (body) => [0, ...[body.length, ~body.length].flatMap((n) => [n & 255, n >> 8 & 255]), ...body];

/** A client that has finished the handshake on a small screen. */
function ready({ width = 4, height = 2, ...opts } = {}) {
  const sent = []; const tiles = []; const events = [];
  const c = new RfbClient({
    send: (b) => sent.push([...b]), onTile: (x, y, w, h, rgba) => tiles.push({ x, y, w, h, rgba: [...rgba] }),
    onResize: (w, h) => events.push(['resize', w, h]), onReady: () => events.push(['ready']), onError: (m) => events.push(['error', m]), ...opts,
  });
  c.feed(Buffer.from('RFB 004.000\n'));
  c.feed(new Uint8Array([1, 1]));
  c.feed(new Uint8Array(be32(0)));
  c.feed(new Uint8Array([...be16(width), ...be16(height), 16, 16, 0, 1, ...be16(31), ...be16(63), ...be16(31), 11, 5, 0, 0, 0, 0, ...be32(1), 65]));
  return { c, sent, tiles, events };
}
const rect = (x, y, w, h, enc, data) => [...be16(x), ...be16(y), ...be16(w), ...be16(h), ...be32(enc), ...data];
const update = (...rects) => new Uint8Array([0, 0, ...be16(rects.length), ...rects.flat()]);
const zrle = (body, block = stored(body)) => [...be32(block.length), ...block];
const RED = [255, 0, 0, 255]; const BLUE = [0, 0, 255, 255]; const GREEN = [0, 255, 0, 255];
const red = [0x00, 0xf8]; const blue = [0x1f, 0x00]; const green = [0xe0, 0x07];
const px = (...c) => c.flat();

test('handshake answers as AMT expects and asks for the first picture', () => {
  const { sent, events } = ready();
  assert.equal(Buffer.from(sent[0]).toString(), 'RFB 003.008\n');
  assert.deepEqual(sent[1], [1]); // no extra VNC password, login already happened
  assert.deepEqual(sent[2], [1]); // shared
  assert.deepEqual(sent[3], [2, 0, 0, 3, ...be32(16), ...be32(0), ...be32(0xffffff21)]);
  assert.deepEqual(sent[4], [3, 0, 0, 0, 0, 0, 0, 4, 0, 2]);
  assert.deepEqual(events, [['resize', 4, 2], ['ready']]);
});

test('low colour mode requests RGB332', () => {
  const { sent } = ready({ lowColour: true });
  assert.deepEqual(sent[4], [0, 0, 0, 0, 8, 8, 0, 1, 0, 7, 0, 7, 0, 3, 5, 2, 0, 0, 0, 0]);
});

const cases = {
  'raw rectangle': rect(0, 0, 2, 1, 0, [...red, ...blue]),
  'raw tile in a compressed block': rect(0, 0, 2, 1, 16, zrle([0, ...red, ...blue])),
  'palette of two': rect(0, 0, 2, 1, 16, zrle([2, ...red, ...blue, 0b01000000])),
  'run lengths': rect(0, 0, 2, 1, 16, zrle([128, ...red, 0, ...blue, 0])),
  'palette with run lengths': rect(0, 0, 2, 1, 16, zrle([130, ...red, ...blue, 0, 1])),
};
for (const [name, r] of Object.entries(cases)) {
  test(`decodes: ${name}`, () => {
    const { c, tiles } = ready();
    c.feed(update(r));
    assert.deepEqual(tiles, [{ x: 0, y: 0, w: 2, h: 1, rgba: px(RED, BLUE) }]);
  });
}

test('decodes a solid tile and then asks for changes only', () => {
  const { c, tiles, sent } = ready();
  c.feed(update(rect(1, 1, 2, 1, 16, zrle([1, ...green]))));
  assert.deepEqual(tiles[0], { x: 1, y: 1, w: 2, h: 1, rgba: px(GREEN, GREEN) });
  assert.deepEqual(sent.at(-1), [3, 1, 0, 0, 0, 0, 0, 4, 0, 2]);
});

test('each palette row starts on a byte boundary', () => {
  const { c, tiles } = ready();
  c.feed(update(rect(0, 0, 3, 2, 16, zrle([2, ...red, ...blue, 0b01000000, 0b10000000]))));
  assert.deepEqual(tiles[0].rgba, px(RED, BLUE, RED, BLUE, RED, RED));
});

test('decodes run lengths above 255', () => {
  const { c, tiles } = ready({ width: 64, height: 64 });
  c.feed(update(rect(0, 0, 64, 64, 16, zrle([128, ...red, ...Array(16).fill(255), 15]))));
  assert.equal(tiles[0].rgba.length, 64 * 64 * 4);
  assert.deepEqual(tiles[0].rgba.slice(-4), RED);
});

test('decodes really compressed blocks that refer back to earlier ones', async () => {
  const { c, tiles } = ready();
  const d = zlib.createDeflateRaw();
  const out = []; d.on('data', (b) => out.push(b));
  const body = Buffer.from([0, ...red, ...blue]);
  for (let i = 0; i < 3; i++) {
    out.length = 0;
    d.write(body);
    await new Promise((r) => d.flush(zlib.constants.Z_SYNC_FLUSH, r));
    c.feed(update(rect(0, 0, 2, 1, 16, zrle(null, [...Buffer.concat(out)]))));
    assert.deepEqual(tiles[i].rgba, px(RED, BLUE));
  }
});

test('the zlib header in front of the very first tile is skipped', () => {
  // Recorded from real AMT 9.1.1: header 78 9c, then a stored block; later tiles come without the header.
  const { c, tiles, events } = ready();
  c.feed(update(rect(0, 0, 4, 2, 16, zrle([1, ...red], [0x78, 0x9c, ...stored([1, ...red])])), rect(0, 0, 4, 2, 16, zrle([1, ...blue]))));
  assert.deepEqual(events.filter(([k]) => k === 'error'), []);
  assert.deepEqual(tiles.map((t) => t.rgba.slice(0, 4)), [RED, BLUE]);
});

test('the header is also skipped in front of a compressed tile, and earlier tiles stay available', async () => {
  const z = zlib.createDeflate(); const parts = []; z.on('data', (d) => parts.push(d));
  const block = async (body) => { parts.length = 0; z.write(Buffer.from(body)); await new Promise((r) => z.flush(zlib.constants.Z_SYNC_FLUSH, r)); return [...Buffer.concat(parts)]; };
  const body = [0, ...px(...Array(8).fill(red))];
  const { c, tiles, events } = ready();
  for (let i = 0; i < 2; i++) c.feed(update(rect(0, 0, 4, 2, 16, zrle(body, await block(body)))));
  assert.deepEqual(events.filter(([k]) => k === 'error'), []);
  assert.equal(tiles.length, 2);
});

test('the result does not depend on how the stream is cut', () => {
  const whole = ready(); const cut = ready();
  const data = update(...Object.values(cases));
  whole.c.feed(data);
  for (const b of data) cut.c.feed(new Uint8Array([b]));
  assert.deepEqual(cut.tiles, whole.tiles);
  assert.equal(cut.tiles.length, 5);
});

test('follows a change of resolution with a full refresh', () => {
  const { c, events, sent } = ready();
  c.feed(update(rect(0, 0, 1920, 1080, 0xffffff21, [])));
  assert.deepEqual(events.at(-1), ['resize', 1920, 1080]);
  assert.deepEqual(sent.at(-1), [3, 0, 0, 0, 0, 0, ...be16(1920), ...be16(1080)]);
});

test('ignores bell and clipboard messages', () => {
  const { c, tiles } = ready();
  c.feed(new Uint8Array([2, 3, 0, 0, 0, ...be32(2), 65, 66, ...update(cases['raw rectangle'])]));
  assert.equal(tiles.length, 1);
});

test('reports broken data instead of drawing outside the tile', () => {
  for (const bad of [rect(0, 0, 65, 1, 16, zrle([1, 0, 0])), rect(0, 0, 2, 1, 16, zrle([128, ...red, 9])), rect(0, 0, 2, 1, 99, []), rect(0, 0, 2, 1, 16, zrle([0, 1]))]) {
    const { c, events, tiles } = ready();
    c.feed(update(bad));
    assert.equal(events.at(-1)[0], 'error');
    assert.equal(tiles.length, 0);
  }
});

test('sends keys and pointer, and clamps the pointer to the screen', () => {
  const { c, sent } = ready();
  c.key(0xff0d, true);
  assert.deepEqual(sent.at(-1), [4, 1, 0, 0, 0, 0, 0xff, 0x0d]);
  c.pointer(99, -5, 1);
  assert.deepEqual(sent.at(-1), [5, 1, 0, 3, 0, 0]);
});

test('input before the handshake is finished is dropped', () => {
  const sent = [];
  const c = new RfbClient({ send: (b) => sent.push(b), onTile() {}, onResize() {}, onReady() {}, onError() {} });
  c.key(65, true); c.pointer(1, 1, 0);
  assert.equal(sent.length, 0);
});

test('keys go by position, so the layout of the remote PC decides', () => {
  const k = (code, shiftKey = false) => keysymFor({ code, shiftKey });
  assert.equal(k('KeyY'), 0x79); // on a German keyboard this key is Z, and the remote PC makes it a z
  assert.equal(k('KeyA', true), 0x41);
  assert.equal(k('Digit7', true), 0x37);
  assert.equal(k('Minus'), 0x2d); // ß
  assert.equal(k('IntlBackslash'), 0x17170056); // < > |
  assert.equal(k('AltRight'), 0xffea);
  assert.equal(k('F12'), 0xffc9);
  assert.equal(k('Unbekannt'), undefined);
});

test('inflater agrees with zlib on random and repetitive data', () => {
  const random = Buffer.from(Array.from({ length: 50000 }, (_, i) => (i * 7919 ^ i >> 3) & 255));
  const text = Buffer.from('Haswell '.repeat(9000));
  for (const data of [random, text, Buffer.from('a')]) for (const opts of [{}, { strategy: zlib.constants.Z_FIXED }, { level: 0 }]) {
    const packed = zlib.deflateRawSync(data, { ...opts, finishFlush: zlib.constants.Z_SYNC_FLUSH });
    assert.ok(Buffer.from(new Inflater().inflate(packed)).equals(data));
  }
});

test('whole path: login, picture, input against the simulated PC', async (t) => {
  const d = await startRedirection({ screen: { width: 200, height: 130, fps: 100 } });
  t.after(() => d.close());
  const { socket, rest } = await openRedirection({ host: '127.0.0.1', port: d.port, user: 'admin', password: 'P@ssw0rd' }, 'KVM');
  const covered = new Set();
  let error = null;
  const c = new RfbClient({ send: (b) => socket.write(b), onTile: (x, y) => covered.add(`${x},${y}`), onResize() {}, onReady() {}, onError: (m) => { error = m; } });
  c.feed(rest);
  socket.on('data', (b) => c.feed(b));
  socket.resume();
  const until = async (f) => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(f(), String(error)); };
  await until(() => covered.size === 12); // 4 x 3 tiles
  c.key(0x61, true); c.key(0x61, false); c.pointer(50, 60, 1);
  await until(() => d.input.length === 3);
  assert.deepEqual(d.input, [['key', 0x61, 1], ['key', 0x61, 0], ['mouse', 50, 60, 1]]);
  socket.destroy();
});
