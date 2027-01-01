import test from 'node:test';
import assert from 'node:assert/strict';
import { openRedirection } from '../src/redirection.js';
import { openSerial } from '../src/serial.js';
import { startRedirection } from '../sim/redirection.js';

async function device(t, opts) {
  const d = await startRedirection(opts);
  t.after(() => d.close());
  return { d, target: { host: '127.0.0.1', port: d.port, user: 'admin', password: 'P@ssw0rd' } };
}
const waitFor = async (check, ms = 2000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = check(); if (v) return v; await new Promise((r) => setTimeout(r, 5)); }
  throw new Error('nicht rechtzeitig eingetreten');
};

test('logs in and hands over the raw screen stream without losing early bytes', async (t) => {
  const { target } = await device(t, { chunk: 1 }); // one byte per packet exercises reassembly
  const { socket, rest } = await openRedirection(target, 'KVM');
  let got = rest;
  socket.on('data', (c) => { got = Buffer.concat([got, c]); });
  socket.resume();
  await waitFor(() => got.length >= 12);
  assert.equal(got.subarray(0, 12).toString(), 'RFB 004.000\n');
  socket.destroy();
});

test('wrong password', async (t) => {
  const { target } = await device(t);
  await assert.rejects(openRedirection({ ...target, password: 'x' }, 'KVM'), { code: 'AUTH' });
});

test('a disabled channel is explained', async (t) => {
  const { target } = await device(t, { refuse: { KVM: 3 } }); // what the real device answers while KVM is off
  await assert.rejects(openRedirection(target, 'KVM'), { code: 'CHANNEL_DISABLED' });
});

test('a busy channel is explained', async (t) => {
  const { target } = await device(t, { refuse: { SOL: 2 } });
  await assert.rejects(openRedirection(target, 'SOL'), { code: 'CHANNEL_BUSY' });
});

test('a device that hangs during login times out', async (t) => {
  const { target } = await device(t, { mute: true });
  await assert.rejects(openRedirection({ ...target, timeout: 200 }, 'SOL'), { code: 'TIMEOUT' });
});

test('serial console carries data both ways', async (t) => {
  const { d, target } = await device(t, { chunk: 3 });
  const serial = await openSerial(target);
  t.after(() => serial.close());
  let out = '';
  serial.on('data', (b) => { out += b.toString('latin1'); });
  await waitFor(() => out.includes('login: '));
  serial.write(Buffer.from('root\r'));
  await waitFor(() => out.includes('root'));
  assert.equal(d.serialInput, 'root\r');
});

test('serial splits long input into messages the device accepts', async (t) => {
  const { d, target } = await device(t);
  const serial = await openSerial(target);
  t.after(() => serial.close());
  const text = 'x'.repeat(5000);
  serial.write(Buffer.from(text));
  await waitFor(() => d.serialInput.length === 5000);
  assert.equal(d.serialInput, text);
  assert.ok(d.largestSerialMessage <= 1000);
});

test('serial sends keep-alives and reports the end of the session once', async (t) => {
  const { d, target } = await device(t);
  const serial = await openSerial({ ...target, keepAlive: 20 });
  await waitFor(() => d.keepAlives >= 2);
  let closes = 0;
  serial.on('close', () => { closes++; });
  d.dropAll();
  await waitFor(() => closes === 1);
  serial.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(closes, 1);
});
