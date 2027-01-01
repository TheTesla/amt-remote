import test from 'node:test';
import assert from 'node:assert/strict';
import { atapi, CD, FLOPPY } from '../src/atapi.js';

const cdb = (...b) => Buffer.from([...b, ...Array(12 - b.length).fill(0)]);
const sized = (op, n, extra = {}) => { const c = cdb(op); c.writeUInt16BE(n, 7); for (const [i, v] of Object.entries(extra)) c[i] = v; return c; };
const NO_MEDIUM = { kind: 'error', sense: 2, asc: 0x3a, asq: 0 };

test('IDE (up to AMT 10): an empty drive says that it has no medium', () => {
  for (const drive of [CD, FLOPPY]) for (const op of [0x00, 0x25, 0x23, 0x28, 0x5a]) assert.deepEqual(atapi(drive, sized(op, 8), 0), NO_MEDIUM);
});

// AMT 11 and later present the drives over USB. There an error in place of data makes the PC reset the drive, again and again.
test('USB (from AMT 11): an empty drive never answers a request for data with an error', () => {
  const asks = [cdb(0x00), cdb(0x25), sized(0x23, 252), sized(0x28, 1), cdb(0x08, 0, 0, 0, 1), cdb(0xa8, 0, 0, 0, 0, 0, 0, 0, 0, 1), cdb(0x1a, 0, 0x3f, 0, 192), cdb(0x1a, 0, 8, 0, 192),
    cdb(0x1e), sized(0x4a, 8), sized(0x4a, 8, { 1: 1, 4: 0x10 }), sized(0x5a, 200, { 2: 0x3f }), sized(0x43, 804), sized(0x46, 512), sized(0x51, 34), sized(0x52, 36)];
  for (const drive of [CD, FLOPPY]) for (const c of asks) assert.notEqual(atapi(drive, c, 0, true).kind, 'error', `${drive} ${c.toString('hex')}`);
  assert.deepEqual([...atapi(FLOPPY, cdb(0x25), 0, true).data], [0, 0, 0, 0, 0, 0, 2, 0]);
  assert.deepEqual([...atapi(FLOPPY, sized(0x23, 252), 0, true).data], [0, 0, 0, 8, 0, 0, 0, 0, 3, 0, 2, 0]); // 3: no medium
  assert.equal(atapi(FLOPPY, sized(0x2a, 1), 0, true).kind, 'error'); // writing sends data, it does not ask for any
});

test('USB: a CD describes its single track', () => {
  assert.deepEqual([...atapi(CD, sized(0x51, 34), 1000, true).data.subarray(0, 7)], [0, 0x20, 0x0e, 1, 1, 1, 1]);
  const track = atapi(CD, sized(0x52, 36), 1000, true).data;
  assert.equal(track.length, 36);
  assert.deepEqual([track.readUInt32BE(24), track.readUInt32BE(28)], [1000, 999]);
  assert.equal(atapi(CD, sized(0x51, 34), 1000).kind, 'error');
});
