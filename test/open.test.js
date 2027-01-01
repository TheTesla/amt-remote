// Start from the desktop (only the Rust program can do that): opens the browser and needs no terminal.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { binary } from '../sim/backend.js';

const skip = process.env.BACKEND !== 'rust' && 'nur für die Rust-Fassung';

async function start(t, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-'));
  const note = path.join(dir, 'opened');
  fs.writeFileSync(path.join(dir, 'xdg-open'), `#!/bin/sh\nprintf %s "$1" > "${note}.part" && mv "${note}.part" "${note}"\n`, { mode: 0o755 });
  const child = spawn(binary, ['--open', '--port', String(port), '--list', path.join(dir, 'hosts.json')], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, stdio: 'ignore' });
  t.after(async () => { child.kill(); if (child.exitCode === null && child.signalCode === null) await once(child, 'exit'); fs.rmSync(dir, { recursive: true }); });
  for (let i = 0; i < 100 && !fs.existsSync(note); i++) await new Promise((r) => { setTimeout(r, 50); });
  return new URL(fs.readFileSync(note, 'utf8'));
}

test('opens the browser with a link that works only once', { skip }, async (t) => {
  const url = await start(t, 0);
  const first = await fetch(url, { redirect: 'manual' });
  assert.equal(first.status, 303);
  const cookie = first.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(new URL('/api/hosts', url), { headers: { cookie } })).status, 200);
  assert.ok(!cookie.includes(url.searchParams.get('key')), 'the link does not reveal the key');
  assert.equal((await fetch(url, { redirect: 'manual' })).status, 401);
});

test('takes another port when the usual one is in use', { skip }, async (t) => {
  const other = net.createServer().listen(0, '127.0.0.1');
  await once(other, 'listening');
  t.after(() => other.close());
  const url = await start(t, other.address().port);
  assert.notEqual(Number(url.port), other.address().port);
  assert.equal((await fetch(url, { redirect: 'manual' })).status, 303);
});
