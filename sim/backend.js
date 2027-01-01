// Runs the same tests against the Node.js server or, with BACKEND=rust, against the Rust program.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { startServer as startNode } from '../src/server.js';

export const binary = process.env.RUST_BINARY ?? fileURLToPath(new URL('../rust/target/debug/amt-remote', import.meta.url));

/** Forwards to whatever port is current at the time of each connection. */
async function forwarder(port) {
  const open = new Set();
  const server = net.createServer((a) => {
    const b = net.connect(port(), '127.0.0.1');
    for (const [s, o] of [[a, b], [b, a]]) { open.add(s); s.on('error', () => {}); s.on('close', () => { open.delete(s); o.destroy(); }); }
    a.pipe(b); b.pipe(a);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, close: () => { open.forEach((s) => s.destroy()); server.close(); } };
}

async function startRust({ port = 0, file, ports, pluginSource }) {
  const web = await forwarder(() => ports().web);
  const redirection = await forwarder(() => ports().redirection);
  const child = spawn(binary, ['--port', String(port), '--list', file, '--device-ports', `${web.port},${redirection.port}`, ...(pluginSource ? ['--plugin-source', pluginSource] : [])], { stdio: ['ignore', 'pipe', 'inherit'] });
  const stop = () => child.kill();
  process.once('exit', stop); // also when the caller just exits
  child.once('exit', () => process.off('exit', stop));
  let out = '';
  const url = await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => { out += d; const m = /http:\/\/\S+/.exec(out); if (m) resolve(m[0]); });
    child.on('exit', () => reject(new Error(`Programm beendet: ${out}`)));
    child.on('error', reject);
  });
  const at = new URL(url);
  return {
    url, port: Number(at.port), address: at.hostname,
    async close() { child.kill('SIGTERM'); if (child.exitCode === null && child.signalCode === null) await once(child, 'exit'); web.close(); redirection.close(); },
  };
}

export const startServer = process.env.BACKEND === 'rust' ? startRust : startNode;
