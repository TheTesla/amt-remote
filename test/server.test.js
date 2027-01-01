import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../sim/backend.js';
import { startWsman } from '../sim/wsman.js';
import { startRedirection } from '../sim/redirection.js';
import { DriveHost } from '../sim/drives.js';
import { makeCertificate } from '../sim/certificate.js';

const cert = makeCertificate();

async function setup(t, { tls = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srv-'));
  const opts = tls ? { tls: cert } : {};
  const web = await startWsman(opts);
  web.state.CIM_KVMRedirectionSAP.EnabledState = '2';
  const redir = await startRedirection({ ...opts, screen: { width: 128, height: 64 }, onDrive: (r, s, sock) => { redir.host = new DriveHost(r, s, sock); return redir.host.run(); } });
  const ports = { web: web.port, redirection: redir.port };
  const app = await startServer({ port: 0, file: path.join(dir, 'hosts.json'), ports: () => ports });
  t.after(async () => { await app.close(); await web.close(); await redir.close(); fs.rmSync(dir, { recursive: true }); });
  const base = `http://127.0.0.1:${app.port}`;
  const login = await fetch(app.url, { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (method, url, body, headers = {}) => {
    const r = await fetch(`${base}/api${url}`, { method, headers: { cookie, 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const host = (await api('POST', '/hosts', { name: 'Büro', address: '127.0.0.1', user: 'admin', tls })).body;
  const connect = (extra = {}) => api('POST', '/sessions', { hostId: host.id, password: 'P@ssw0rd', ...extra });
  return { dir, web, redir, app, base, cookie, api, host, connect, ports };
}
function socket({ app, cookie }, url, headers = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${app.port}${url}`, { headers: { cookie, origin: `http://127.0.0.1:${app.port}`, ...headers } });
  ws.binary = Buffer.alloc(0); ws.texts = [];
  ws.on('message', (d, isBinary) => { if (isBinary) ws.binary = Buffer.concat([ws.binary, d]); else ws.texts.push(JSON.parse(d)); });
  ws.on('error', (e) => { ws.failure = e.message; });
  return ws;
}
const until = async (f) => { for (let i = 0; i < 400; i++) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 5)); } assert.fail(`nicht eingetreten: ${f}`); };

test('only listens locally and needs the access key from the start link', async (t) => {
  const s = await setup(t);
  assert.equal(s.app.address, '127.0.0.1');
  assert.equal((await fetch(`${s.base}/api/hosts`)).status, 401);
  assert.equal((await fetch(`${s.base}/?key=falsch`, { redirect: 'manual' })).status, 401);
  assert.equal((await s.api('GET', '/hosts')).status, 200);
});

test('refuses foreign origins and host names, which stops other websites from reaching in', async (t) => {
  const s = await setup(t);
  assert.equal((await s.api('POST', '/hosts', { name: 'x', address: 'y' }, { origin: 'http://boese.example' })).status, 403);
  const status = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: s.app.port, path: '/api/hosts', headers: { host: 'boese.example', cookie: s.cookie } }, (r) => { r.resume(); resolve(r.statusCode); }));
  assert.equal(status, 403);
  const ws = socket(s, '/ws/screen?session=x', { origin: 'http://boese.example' });
  await until(() => ws.failure);
  assert.match(ws.failure, /403/);
});

test('PC list is stored without password and only readable by the user', async (t) => {
  const s = await setup(t);
  await s.connect();
  const file = path.join(s.dir, 'hosts.json');
  assert.ok(!fs.readFileSync(file, 'utf8').includes('P@ssw0rd'));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await s.api('GET', '/hosts')).body[0].name, 'Büro');
  await s.api('DELETE', `/hosts/${s.host.id}`);
  assert.deepEqual((await s.api('GET', '/hosts')).body, []);
});

test('rejects incomplete PC entries', async (t) => {
  const s = await setup(t);
  for (const bad of [{}, { name: 'a', address: 'http://x/' }, { name: 'a', address: 'a b' }]) assert.equal((await s.api('POST', '/hosts', bad)).status, 400);
});

test('connects, reports status, disconnects', async (t) => {
  const s = await setup(t);
  const { status, body } = await s.connect();
  assert.equal(status, 200);
  assert.equal(body.status.version, '9.1.1');
  assert.equal((await s.api('GET', `/sessions/${body.id}`)).body.status.power, 'on');
  await s.api('DELETE', `/sessions/${body.id}`);
  assert.equal((await s.api('GET', `/sessions/${body.id}`)).status, 404);
});

test('wrong password gives a clear error', async (t) => {
  const s = await setup(t);
  const r = await s.connect({ password: 'x' });
  assert.equal(r.status, 502);
  assert.equal(r.body.error.code, 'AUTH');
});

test('TLS: unknown certificate must be confirmed once, a changed one again', async (t) => {
  const s = await setup(t, { tls: true });
  const first = await s.connect();
  assert.equal(first.status, 409);
  assert.equal(first.body.error.code, 'CERT_UNKNOWN');
  assert.equal(s.web.challenges, 0); // nothing was sent yet
  const { fingerprint } = first.body.error;
  assert.equal((await s.connect({ trust: 'AA:BB' })).status, 409);
  assert.equal((await s.connect({ trust: fingerprint })).status, 200);
  assert.equal((await s.connect()).status, 200);
  const other = await startWsman({ tls: makeCertificate('anders') });
  t.after(() => other.close());
  s.ports.web = other.port;
  const changed = await s.connect();
  assert.equal(changed.body.error.code, 'CERT_CHANGED');
});

test('screen: carries picture and input', async (t) => {
  const s = await setup(t);
  const { id } = (await s.connect()).body;
  const ws = socket(s, `/ws/screen?session=${id}`);
  await until(() => ws.binary.length >= 12);
  assert.equal(ws.binary.subarray(0, 4).toString(), 'RFB ');
  ws.send(Buffer.from('RFB 003.008\n'));
  await until(() => ws.binary.length >= 14);
  ws.close();
  await until(() => s.redir.sockets.size === 0);
});

test('screen: reasons for a refusal reach the browser', async (t) => {
  const s = await setup(t);
  const { id } = (await s.connect()).body;
  s.redir.refuse.KVM = 3;
  const ws = socket(s, `/ws/screen?session=${id}`);
  await until(() => ws.texts.length);
  assert.equal(ws.texts[0].error.code, 'CHANNEL_DISABLED');
});

test('console: carries output and input', async (t) => {
  const s = await setup(t);
  const { id } = (await s.connect()).body;
  const ws = socket(s, `/ws/serial?session=${id}`);
  await until(() => ws.binary.includes('login: '));
  ws.send(Buffer.from('ls\r'));
  await until(() => s.redir.serialInput === 'ls\r');
  ws.close();
});

test('drives: attach, show progress, detach', async (t) => {
  const s = await setup(t);
  const { id } = (await s.connect()).body;
  const iso = path.join(s.dir, 'a.iso'); fs.writeFileSync(iso, Buffer.alloc(4096, 7));
  const r = await s.api('POST', `/sessions/${id}/drives`, { cd: iso });
  assert.equal(r.status, 200);
  const c = Buffer.alloc(12); c[0] = 0x28; c[8] = 2;
  assert.equal((await s.redir.host.command(0xb0, c)).data.length, 4096);
  assert.deepEqual((await s.api('GET', `/sessions/${id}/drives`)).body, { attached: true, error: null, cd: { name: 'a.iso', size: 4096, bytesRead: 4096 }, floppy: null });
  await s.api('DELETE', `/sessions/${id}/drives`);
  assert.equal((await s.api('GET', `/sessions/${id}/drives`)).body.attached, false);
});

test('drives: starting from an image needs an attached image', async (t) => {
  const s = await setup(t);
  const { id } = (await s.connect()).body;
  const r = await s.api('POST', `/sessions/${id}/power`, { action: 'reset', boot: 'cd' });
  assert.equal(r.status, 400);
  assert.equal(s.web.calls.length, 0);
});

test('file picker shows folders and images only', async (t) => {
  const s = await setup(t);
  for (const f of ['b.ISO', 'a.img', 'geheim.txt', '.versteckt.iso']) fs.writeFileSync(path.join(s.dir, f), 'x');
  fs.mkdirSync(path.join(s.dir, 'ordner'));
  const r = (await s.api('GET', `/files?dir=${encodeURIComponent(s.dir)}`)).body;
  assert.deepEqual(r.entries.map((e) => [e.name, e.folder]), [['ordner', true], ['a.img', false], ['b.ISO', false]]);
  assert.equal(r.parent, path.dirname(s.dir));
  assert.equal((await s.api('GET', '/files?dir=/gibt/es/nicht')).status, 400);
});

test('power, consent, hardware and log are reachable', async (t) => {
  const s = await setup(t);
  const { id } = (await s.connect()).body;
  const p = `/sessions/${id}`;
  assert.equal((await s.api('POST', `${p}/consent`, { step: 'request' })).body.consent.waiting, true);
  assert.equal((await s.api('POST', `${p}/consent`, { step: 'submit', code: '123456' })).body.consent.granted, true);
  assert.equal((await s.api('POST', `${p}/power`, { action: 'off' })).body.power, 'off');
  assert.equal((await s.api('POST', `${p}/features`)).body.features.screen, 'on');
  assert.equal((await s.api('GET', `${p}/hardware`)).body.memory.length, 4);
  assert.equal((await s.api('GET', `${p}/log`)).body.length, 3);
});

test('serves the page with a strict content policy, and nothing outside its folder', async (t) => {
  const s = await setup(t);
  const r = await fetch(`${s.base}/`, { headers: { cookie: s.cookie } });
  assert.match(r.headers.get('content-type'), /text\/html/);
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  for (const u of ['/..%2fpackage.json', '/%2e%2e/package.json', '/gibtsnicht', '/%']) assert.ok([400, 404].includes((await fetch(s.base + u)).status), u);
  assert.equal((await fetch(`${s.base}/vendor/xterm.mjs`)).status, 200);
});
