import test from 'node:test';
import assert from 'node:assert/strict';
import { WsmanClient } from '../src/wsman.js';
import { AmtDevice } from '../src/device.js';
import { startWsman } from '../sim/wsman.js';

async function setup(t) {
  const sim = await startWsman();
  const c = new WsmanClient({ host: '127.0.0.1', port: sim.port, user: 'admin', password: 'P@ssw0rd' });
  t.after(() => { c.close(); return sim.close(); });
  return { sim, d: new AmtDevice(c) };
}
const steps = (sim) => sim.calls.map(([c, m]) => `${c}.${m}`);

test('summarises the state of the PC', async (t) => {
  const { d } = await setup(t);
  assert.deepEqual(await d.status(), {
    version: '9.1.1', power: 'on', features: { screen: 'off', serial: 'on', drives: 'on' },
    consent: { policy: 'screen', granted: false, waiting: false, changeable: true },
  });
});

test('screen: distinguishes blocked in the BIOS menu from not available', async (t) => {
  const { d, sim } = await setup(t);
  sim.state.IPS_KVMRedirectionSettingData.EnabledByMEBx = 'false';
  assert.equal((await d.status()).features.screen, 'blocked');
  delete sim.state.CIM_KVMRedirectionSAP; delete sim.state.IPS_KVMRedirectionSettingData;
  assert.equal((await d.status()).features.screen, 'missing');
});

test('switches all remote channels on', async (t) => {
  const { d, sim } = await setup(t);
  Object.assign(sim.state.AMT_RedirectionService, { EnabledState: '32768', ListenerEnabled: 'false' });
  await d.enableFeatures();
  assert.deepEqual((await d.status()).features, { screen: 'on', serial: 'on', drives: 'on' });
  assert.equal(sim.state.AMT_RedirectionService.ListenerEnabled, 'true');
});

test('reset into the BIOS sets a one-time boot option first', async (t) => {
  const { d, sim } = await setup(t);
  await d.power('reset', 'bios');
  assert.deepEqual(steps(sim), ['CIM_BootConfigSetting.ChangeBootOrder', 'AMT_BootSettingData.Put', 'CIM_BootService.SetBootConfigRole', 'CIM_PowerManagementService.RequestPowerStateChange']);
  const put = sim.calls[1][2];
  assert.equal(put.BIOSSetup, 'true'); assert.equal(put.UseIDER, 'false');
  assert.equal(sim.calls[3][2].PowerState, '10');
});

test('boots from the image passed through', async (t) => {
  const { d, sim } = await setup(t);
  await d.power('reset', 'cd');
  assert.equal(sim.calls[1][2].UseIDER, 'true'); assert.equal(sim.calls[1][2].IDERBootDevice, '1');
  sim.calls.length = 0;
  await d.power('reset', 'floppy');
  assert.equal(sim.calls[1][2].IDERBootDevice, '0');
});

test('a normal reset clears options left over from an earlier attempt', async (t) => {
  const { d, sim } = await setup(t);
  Object.assign(sim.state.AMT_BootSettingData, { BIOSSetup: 'true', UseIDER: 'true', LockKeyboard: 'true' });
  await d.power('reset');
  const put = sim.calls[1][2];
  assert.deepEqual([put.BIOSSetup, put.UseIDER, put.LockKeyboard], ['false', 'false', 'false']);
});

test('sends BIOS output to the serial console when asked', async (t) => {
  const { d, sim } = await setup(t);
  await d.power('reset', 'bios', { serial: true });
  assert.equal(sim.calls[1][2].UseSOL, 'true');
  sim.calls.length = 0;
  await d.power('reset', 'bios');
  assert.equal(sim.calls[1][2].UseSOL, 'false');
});

test('switching off touches no boot options; a reset of a PC that is off turns it on', async (t) => {
  const { d, sim } = await setup(t);
  await d.power('off');
  assert.deepEqual(steps(sim), ['CIM_PowerManagementService.RequestPowerStateChange']);
  assert.equal((await d.status()).power, 'off');
  await d.power('reset', 'bios');
  assert.equal(sim.calls.at(-1)[2].PowerState, '2');
  assert.equal((await d.status()).power, 'on');
});

test('rejects unknown actions', async (t) => {
  const { d, sim } = await setup(t);
  await assert.rejects(d.power('explode'), { code: 'INPUT' });
  await assert.rejects(d.power('reset', 'toString'), { code: 'INPUT' });
  assert.equal(sim.calls.length, 0);
});

test('consent: request, wrong code, right code', async (t) => {
  const { d, sim } = await setup(t);
  await d.requestConsent();
  assert.equal((await d.status()).consent.waiting, true);
  await assert.rejects(d.submitConsent('999999'), { code: 'CONSENT_WRONG' });
  await assert.rejects(d.submitConsent('12<x'), { code: 'INPUT' });
  await d.submitConsent(sim.consentCode);
  assert.equal((await d.status()).consent.granted, true);
  await d.cancelConsent();
  assert.equal((await d.status()).consent.granted, false);
});

test('collects the hardware', async (t) => {
  const { d } = await setup(t);
  const h = await d.hardware();
  assert.equal(h.board.model, 'Q87-SIM');
  assert.deepEqual(h.bios, { vendor: 'American Megatrends Inc.', version: '2.2a', date: '2015-04-13' });
  assert.deepEqual(h.processors, [{ name: 'Intel(R) Core(TM) i7-4770 CPU @ 3.40GHz', maxMhz: 3900 }]);
  assert.equal(h.memory.length, 4);
  assert.deepEqual(h.memory[0], { slot: 'P0_Node0_Channel0_Dimm0', bytes: 8589934592, vendor: 'Samsung', part: 'M391B1G73BH0-YK0' });
  assert.deepEqual(h.disks, [{ model: 'SIM SSD 512GB', bytes: 512110190000 }]);
});

test('missing parts of the inventory do not hide the rest', async (t) => {
  const { d, sim } = await setup(t);
  delete sim.state.CIM_BIOSElement; delete sim.state.CIM_PhysicalPackage;
  const h = await d.hardware();
  assert.equal(h.bios, null); assert.equal(h.board.model, 'Q87-SIM');
});

test('reads the whole event log, newest first', async (t) => {
  const { d } = await setup(t);
  const log = await d.eventLog();
  assert.equal(log.length, 3);
  assert.deepEqual(log[0], { time: '2026-01-01 00:02:00', severity: 'info', text: 'Laufwerksumleitung gestartet' });
  assert.equal(log[1].severity, 'critical');
  // Real AMT 9.1.1 marks this ordinary progress message as critical.
  assert.deepEqual([log[2].text, log[2].severity], ['Betriebssystem wird gestartet', 'info']);
});
