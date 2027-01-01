import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { openSocket } from '../src/transport.js';
import { makeCertificate } from '../sim/certificate.js';

const cert = makeCertificate();

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

test('opens a plain connection', async (t) => {
  const port = await listen(net.createServer((s) => s.end('hi')), t);
  const s = await openSocket({ host: '127.0.0.1', port });
  const [d] = await once(s, 'data');
  assert.equal(d.toString(), 'hi');
});

for (const version of ['TLSv1', 'TLSv1.1', 'TLSv1.2']) {
  test(`talks ${version} with an RSA/AES-CBC/SHA1 cipher like old firmware`, async (t) => {
    const server = tls.createServer({ ...cert, minVersion: version, maxVersion: version, ciphers: 'AES128-SHA:@SECLEVEL=0' }, (s) => s.end('ok'));
    const port = await listen(server, t);
    const seen = [];
    const s = await openSocket({ host: '127.0.0.1', port, tls: true, checkCertificate: (fp) => seen.push(fp) });
    assert.equal(s.getProtocol(), version);
    assert.match(seen[0], /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    s.destroy();
  });
}

test('retries with TLS 1.0 when the device drops newer handshakes', async (t) => {
  const inner = tls.createServer({ ...cert, minVersion: 'TLSv1', maxVersion: 'TLSv1', ciphers: 'AES128-SHA:@SECLEVEL=0' });
  const server = net.createServer((raw) => raw.once('data', (hello) => {
    const offersNewer = hello[9] === 3 && hello[10] > 1; // client_version in the ClientHello
    if (offersNewer) return raw.destroy();
    raw.pause();
    raw.unshift(hello);
    inner.emit('connection', raw);
  }));
  const port = await listen(server, t);
  const s = await openSocket({ host: '127.0.0.1', port, tls: true, checkCertificate() {} });
  assert.equal(s.getProtocol(), 'TLSv1');
  s.destroy();
});

test('an untrusted certificate aborts before any data is sent', async (t) => {
  let received = 0;
  const server = tls.createServer({ ...cert }, (s) => s.on('data', (d) => { received += d.length; }).on('error', () => {}));
  const port = await listen(server, t);
  await assert.rejects(
    openSocket({ host: '127.0.0.1', port, tls: true, checkCertificate() { throw new Error('nicht vertraut'); } }),
    /nicht vertraut/);
  assert.equal(received, 0);
});

test('explains a refused connection', async () => {
  await assert.rejects(openSocket({ host: '127.0.0.1', port: 1 }), { code: 'REFUSED' });
});

test('gives up after the timeout', async (t) => {
  const port = await listen(net.createServer((s) => s.on('error', () => {})), t);
  await assert.rejects(openSocket({ host: '127.0.0.1', port, tls: true, timeout: 200, checkCertificate() {} }), { code: 'TIMEOUT' });
});
