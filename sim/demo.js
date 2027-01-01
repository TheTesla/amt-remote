// Starts a simulated PC and the remote control, to try everything without hardware.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './backend.js';
import { startWsman } from './wsman.js';
import { startRedirection } from './redirection.js';
import { DriveHost } from './drives.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intlremote-demo-'));
const web = await startWsman();
const redirection = await startRedirection({
  refuse: { KVM: 3 }, screen: { width: 1280, height: 720 },
  onDrive: (r, send, socket) => { redirection.host = new DriveHost(r, send, socket); return redirection.host.run(); },
});
web.screenOpen = () => redirection.screens > 0;
web.consoleOpen = () => redirection.consoles > 0;
web.drivesOpen = () => redirection.drives > 0;
setInterval(() => { redirection.refuse.KVM = web.state.CIM_KVMRedirectionSAP.EnabledState === '2' ? undefined : 3; }, 100).unref();
const file = path.join(dir, 'hosts.json');
fs.writeFileSync(file, JSON.stringify([{ id: 'demo', name: 'Simulierter PC', address: '127.0.0.1', user: 'admin', tls: false, fingerprint: null }]));
const app = await startServer({ port: Number(process.env.PORT ?? 3651), file, pluginSource: process.env.PLUGIN_SOURCE, ports: () => ({ web: web.port, redirection: redirection.port }) });
console.log(`Vorführung ohne echten PC: ${app.url}\nPasswort: P@ssw0rd   Zustimmungscode: 123456`);
process.once('SIGINT', async () => { await app.close(); fs.rmSync(dir, { recursive: true }); process.exit(); });
export { app, web, redirection };
