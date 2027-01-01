#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { startServer } from '../src/server.js';

const { values } = parseArgs({ options: { port: { type: 'string', default: '3650' }, help: { type: 'boolean', short: 'h' } } });
if (values.help) {
  console.log('Aufruf: intlremote [--port 3650]\nStartet die Fernsteuerung. Der angezeigte Link öffnet sie im Browser.');
  process.exit();
}
const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
try {
  const app = await startServer({ port: Number(values.port), file: path.join(config, 'intlremote', 'hosts.json') });
  console.log(`AMT-Fernsteuerung läuft. Im Browser öffnen:\n\n  ${app.url}\n\nBeenden mit Strg+C.`);
  for (const s of ['SIGINT', 'SIGTERM']) process.once(s, () => app.close().then(() => process.exit()));
} catch (e) {
  console.error(e.code === 'EADDRINUSE' ? `Port ${values.port} ist belegt. Mit --port einen anderen wählen.` : e.message);
  process.exit(1);
}
