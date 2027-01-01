import test from 'node:test';
import assert from 'node:assert/strict';
import { WsmanClient } from '../src/wsman.js';
import { startWsman } from '../sim/wsman.js';

async function setup(t, { sim = {}, client = {} } = {}) {
  const device = await startWsman(sim);
  t.after(() => device.close());
  const c = new WsmanClient({ host: '127.0.0.1', port: device.port, user: 'admin', password: 'P@ssw0rd', ...client });
  t.after(() => c.close());
  return { device, c };
}

test('reads an object after digest login', async (t) => {
  const { c } = await setup(t);
  const r = await c.get('AMT_RedirectionService');
  assert.equal(r.EnabledState, '32771');
});

test('a wrong password is reported once and not retried into a lockout', async (t) => {
  const { c, device } = await setup(t, { client: { password: 'falsch' } });
  await assert.rejects(c.get('AMT_RedirectionService'), { code: 'AUTH' });
  assert.equal(device.failedLogins, 1);
});

test('reuses the nonce, and logs in again when the device calls it stale', async (t) => {
  const { c, device } = await setup(t);
  await c.get('AMT_RedirectionService');
  await c.get('AMT_RedirectionService');
  assert.equal(device.challenges, 1);
  device.expireNonces();
  await c.get('AMT_RedirectionService');
  assert.equal(device.challenges, 2);
});

test('enumerate keeps pulling until the end of the sequence', async (t) => {
  const { c } = await setup(t); // the simulator returns one item per pull, as real AMT 9.1 does for some classes
  const chips = await c.enumerate('CIM_PhysicalMemory');
  assert.equal(chips.length, 4);
  assert.equal(chips[3].BankLabel, 'P0_Node0_Channel1_Dimm1');
});

test('enumerate returns an empty list for an empty class', async (t) => {
  const { c, device } = await setup(t);
  device.state.CIM_PhysicalMemory = [];
  assert.deepEqual(await c.enumerate('CIM_PhysicalMemory'), []);
});

test('put sends the whole object back and escapes values', async (t) => {
  const { c, device } = await setup(t);
  const r = await c.get('AMT_RedirectionService');
  await c.put('AMT_RedirectionService', { ...r, ListenerEnabled: 'false', ElementName: 'a<b&"c"' });
  assert.equal(device.state.AMT_RedirectionService.ListenerEnabled, 'false');
  assert.equal(device.state.AMT_RedirectionService.ElementName, 'a<b&"c"');
});

test('invoke returns the output and turns error codes into errors', async (t) => {
  const { c, device } = await setup(t);
  await c.invoke('CIM_KVMRedirectionSAP', 'RequestStateChange', { RequestedState: 2 });
  assert.equal(device.state.CIM_KVMRedirectionSAP.EnabledState, '2');
  device.nextReturnValue = 2081;
  await assert.rejects(c.invoke('CIM_KVMRedirectionSAP', 'RequestStateChange', { RequestedState: 2 }), { code: 'CONSENT_REQUIRED' });
});

test('unknown classes give a fault error', async (t) => {
  const { c } = await setup(t);
  await assert.rejects(c.get('CIM_DoesNotExist'), { code: 'FAULT' });
});

test('parallel calls are sent one after another', async (t) => {
  const { c, device } = await setup(t, { sim: { delay: 20 } });
  await Promise.all([1, 2, 3].map(() => c.get('AMT_RedirectionService')));
  assert.equal(device.maxParallel, 1);
});

test('times out when the device stops answering', async (t) => {
  const { c, device } = await setup(t, { client: { timeout: 300 } });
  device.mute = true;
  await assert.rejects(c.get('AMT_RedirectionService'), { code: 'TIMEOUT' });
});
