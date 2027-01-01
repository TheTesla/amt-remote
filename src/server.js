import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { AmtDevice } from './device.js';
import { AmtError } from './errors.js';
import { HostStore } from './store.js';
import { WsmanClient } from './wsman.js';
import { openRedirection } from './redirection.js';
import { openSerial } from './serial.js';
import { openDrives } from './drives.js';
import { Plugins } from './plugins.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const VENDOR = { '/vendor/xterm.mjs': 'node_modules/@xterm/xterm/lib/xterm.mjs', '/vendor/xterm.css': 'node_modules/@xterm/xterm/css/xterm.css' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const IMAGE = /\.(iso|img|ima|flp|vfd)$/i;
const STATUS = { INPUT: 400, IMAGE: 400, GONE: 404, ROUTE: 404, CERT_UNKNOWN: 409, CERT_CHANGED: 409 };
const MAX_UNSENT = 2 ** 21;

/** Starts the local server. Only reachable from this computer and only with the key in the returned url. */
export async function startServer({ port = 3650, file, pluginSource, ports = (h) => (h.tls ? { web: 16993, redirection: 16995 } : { web: 16992, redirection: 16994 }) }) {
  const store = await HostStore.open(file);
  const plugins = new Plugins(path.join(path.dirname(file), 'plugins'), pluginSource);
  const sessions = new Map();
  const key = crypto.randomBytes(24).toString('base64url');
  const address = '127.0.0.1';
  let cookieName; let allowedHosts;

  const session = (id) => sessions.get(id) ?? (() => { throw new AmtError('GONE', 'Die Verbindung besteht nicht mehr. Bitte neu verbinden.'); })();

  async function connect({ hostId, password, trust }) {
    const host = store.get(hostId);
    if (!host) throw new AmtError('GONE', 'Diesen PC gibt es in der Liste nicht.');
    if (typeof password !== 'string' || !password) throw new AmtError('INPUT', 'Bitte das Passwort eingeben.');
    let accepted = null;
    const checkCertificate = (fingerprint) => {
      if (fingerprint === host.fingerprint) return;
      if (fingerprint === trust) { accepted = fingerprint; return; }
      throw host.fingerprint
        ? new AmtError('CERT_CHANGED', 'Das Zertifikat des PCs hat sich geändert. Das kann an einer Neueinrichtung liegen, oder jemand fängt die Verbindung ab.', { fingerprint })
        : new AmtError('CERT_UNKNOWN', 'Dieser PC ist noch unbekannt. Bitte das Zertifikat bestätigen.', { fingerprint });
    };
    const target = { host: host.address, user: host.user, password, tls: host.tls, checkCertificate };
    const wsman = new WsmanClient({ ...target, port: ports(host).web });
    const device = new AmtDevice(wsman);
    let status;
    try { status = await device.status(); } catch (e) { wsman.close(); throw e; }
    if (accepted) await store.trust(host.id, accepted);
    const s = { id: crypto.randomUUID(), device, wsman, target: { ...target, port: ports(host).redirection }, usb: parseInt(status.version, 10) >= 11, drives: null, driveError: null, channels: new Set() };
    sessions.set(s.id, s);
    return { id: s.id, status };
  }

  function disconnect(s) {
    sessions.delete(s.id);
    s.drives?.close();
    s.channels.forEach((ws) => ws.close());
    s.wsman.close();
  }

  const driveState = (s) => ({ attached: !!s.drives, error: s.driveError, ...(s.drives ? { cd: s.drives.stats.cd ?? null, floppy: s.drives.stats.floppy ?? null } : { cd: null, floppy: null }) });

  async function attach(s, { cd, floppy, start = 'now' }) {
    if (!['now', 'reboot'].includes(start) || [cd, floppy].some((f) => f && typeof f !== 'string')) throw new AmtError('INPUT', 'Ungültige Angaben.');
    s.drives?.close();
    s.drives = null;
    s.driveError = null;
    const drives = await openDrives(s.target, { cd, floppy, start, usb: s.usb });
    if (!sessions.has(s.id)) { drives.close(); session(s.id); }
    s.drives = drives;
    s.images = { cd, floppy, start };
    drives.on('close', (e) => { if (s.drives === drives) { s.drives = null; s.driveError = e?.message ?? null; } });
    return driveState(s);
  }

  async function power(s, { action, boot = 'normal', serial = false }) {
    if ((boot === 'cd' && !s.drives?.stats.cd) || (boot === 'floppy' && !s.drives?.stats.floppy)) throw new AmtError('INPUT', 'Zum Starten vom Image muss es zuerst eingebunden sein.');
    // The PC refuses to switch off while images are attached.
    const again = action === 'off' && s.drives ? s.images : null;
    if (again) { s.drives.close(); s.drives = null; }
    try { await s.device.power(action, boot, { serial: serial === true }); } finally { if (again) await attach(s, again).catch(() => {}); }
    return s.device.status();
  }

  async function consent(s, { step, code, required }) {
    if (step === 'request') await s.device.requestConsent();
    else if (step === 'submit') await s.device.submitConsent(String(code));
    else if (step === 'cancel') await s.device.cancelConsent();
    else if (step === 'policy' && typeof required === 'boolean') await s.device.setConsentRequired(required);
    else throw new AmtError('INPUT', 'Unbekannter Schritt.');
    return s.device.status();
  }

  async function listFiles(dir) {
    const here = path.resolve(dir || os.homedir());
    let found;
    try { found = await fs.readdir(here, { withFileTypes: true }); } catch { throw new AmtError('INPUT', `Der Ordner „${here}“ lässt sich nicht öffnen.`); }
    const entries = [];
    for (const e of found) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(here, e.name);
      const kind = e.isSymbolicLink() ? await fs.stat(full).catch(() => null) : e;
      if (kind?.isDirectory()) entries.push({ name: e.name, path: full, folder: true });
      else if (kind?.isFile() && IMAGE.test(e.name)) entries.push({ name: e.name, path: full, folder: false, size: (await fs.stat(full).catch(() => null))?.size ?? 0 });
    }
    entries.sort((a, b) => b.folder - a.folder || a.name.localeCompare(b.name, 'de', { sensitivity: 'base' }));
    return { dir: here, parent: path.dirname(here) === here ? null : path.dirname(here), entries };
  }

  const routes = [
    ['GET', /^\/hosts$/, () => store.list()],
    ['POST', /^\/hosts$/, async (_m, body) => { const { fingerprint, ...h } = await store.add(body); return h; }],
    ['DELETE', /^\/hosts\/([\w-]+)$/, async ([id]) => { await store.remove(id); return {}; }],
    ['POST', /^\/quit$/, () => { setTimeout(close, 100); return {}; }], // after the answer
    ['GET', /^\/plugins$/, () => plugins.list()],
    ['POST', /^\/plugins\/([\w-]+)$/, ([id]) => plugins.install(id)],
    ['DELETE', /^\/plugins\/([\w-]+)$/, ([id]) => plugins.uninstall(id)],
    ['GET', /^\/files$/, (_m, _b, query) => listFiles(query.get('dir'))],
    ['POST', /^\/sessions$/, (_m, body) => connect(body)],
    ['GET', /^\/sessions\/([\w-]+)$/, async ([id]) => ({ id, status: await session(id).device.status() })],
    ['DELETE', /^\/sessions\/([\w-]+)$/, ([id]) => { disconnect(session(id)); return {}; }],
    ['POST', /^\/sessions\/([\w-]+)\/power$/, ([id], body) => power(session(id), body)],
    ['POST', /^\/sessions\/([\w-]+)\/features$/, async ([id]) => { const { device } = session(id); await device.enableFeatures(); return device.status(); }],
    ['POST', /^\/sessions\/([\w-]+)\/consent$/, ([id], body) => consent(session(id), body)],
    ['GET', /^\/sessions\/([\w-]+)\/hardware$/, ([id]) => session(id).device.hardware()],
    ['GET', /^\/sessions\/([\w-]+)\/log$/, ([id]) => session(id).device.eventLog()],
    ['GET', /^\/sessions\/([\w-]+)\/drives$/, ([id]) => driveState(session(id))],
    ['POST', /^\/sessions\/([\w-]+)\/drives$/, ([id], body) => attach(session(id), body)],
    ['DELETE', /^\/sessions\/([\w-]+)\/drives$/, ([id]) => { const s = session(id); s.drives?.close(); s.drives = null; s.driveError = null; return driveState(s); }],
  ];

  const sameKey = (given) => { const a = Buffer.from(given ?? ''); const b = Buffer.from(key); return a.length === b.length && crypto.timingSafeEqual(a, b); };
  const loggedIn = (req) => (req.headers.cookie ?? '').split(/;\s*/).some((c) => c.startsWith(`${cookieName}=`) && sameKey(c.slice(cookieName.length + 1)));
  // Blocks other websites in the same browser, including DNS rebinding.
  const trustedOrigin = (req) => allowedHosts.includes(req.headers.host) && (!req.headers.origin || allowedHosts.some((h) => req.headers.origin === `http://${h}`));

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) { size += c.length; if (size > 65536) throw new AmtError('INPUT', 'Anfrage zu groß.'); chunks.push(c); }
    if (!size) return {};
    try { const v = JSON.parse(Buffer.concat(chunks)); if (v && typeof v === 'object') return v; } catch { /* reported below */ }
    throw new AmtError('INPUT', 'Ungültige Anfrage.');
  }

  async function handle(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
    const refuse = (status, code, message) => json(status, { error: { code, message } });
    if (!trustedOrigin(req)) return refuse(403, 'ORIGIN', 'Zugriff nur über die lokale Adresse.');
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname.startsWith('/api/')) {
      if (!loggedIn(req)) return refuse(401, 'KEY', 'Bitte den Link aus dem Terminal öffnen.');
      const local = url.pathname.slice(4);
      const matches = routes.filter(([, re]) => re.test(local));
      const route = matches.find(([m]) => m === req.method);
      if (!route) return refuse(matches.length ? 405 : 404, 'ROUTE', 'Unbekannte Anfrage.');
      try {
        const body = req.method === 'POST' ? await readBody(req) : {};
        return json(200, await route[2](route[1].exec(local).slice(1), body, url.searchParams));
      } catch (e) {
        if (!(e instanceof AmtError)) { console.error(e); return refuse(500, 'INTERNAL', 'Unerwarteter Fehler im Programm. Einzelheiten stehen im Terminal.'); }
        return json(STATUS[e.code] ?? 502, { error: { code: e.code, message: e.message, fingerprint: e.fingerprint } });
      }
    }

    if (url.searchParams.has('key')) {
      if (!sameKey(url.searchParams.get('key'))) return refuse(401, 'KEY', 'Der Link ist abgelaufen. Bitte den aktuellen Link aus dem Terminal öffnen.');
      res.writeHead(303, { Location: '/', 'Set-Cookie': `${cookieName}=${key}; HttpOnly; SameSite=Strict; Path=/` });
      return res.end();
    }
    return serveFile(url.pathname, res, refuse);
  }

  async function serveFile(pathname, res, refuse) {
    let full;
    if (Object.hasOwn(VENDOR, pathname)) full = path.join(ROOT, VENDOR[pathname]);
    else {
      let decoded;
      try { decoded = decodeURIComponent(pathname); } catch { return refuse(400, 'ROUTE', 'Ungültige Adresse.'); }
      full = path.join(PUBLIC, decoded === '/' ? 'index.html' : decoded);
      if (!full.startsWith(PUBLIC + path.sep)) return refuse(404, 'ROUTE', 'Nicht gefunden.');
    }
    let content;
    try { content = await fs.readFile(full); } catch { return refuse(404, 'ROUTE', 'Nicht gefunden.'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] ?? 'application/octet-stream',
      'Content-Security-Policy': `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ${allowedHosts.map((h) => `ws://${h}`).join(' ')}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    });
    res.end(content);
  }

  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  const CHANNELS = { '/ws/screen': screenChannel, '/ws/serial': serialChannel };

  async function screenChannel(s, ws) {
    const { socket, rest } = await openRedirection(s.target, 'KVM');
    ws.on('message', (d, binary) => { if (binary) socket.write(d); });
    socket.on('data', (d) => {
      ws.send(d, () => { if (socket.isPaused() && ws.bufferedAmount < MAX_UNSENT) socket.resume(); });
      if (ws.bufferedAmount > MAX_UNSENT) socket.pause();
    });
    socket.on('error', () => {});
    socket.on('close', () => ws.fail(new AmtError('CONNECTION', 'Der PC hat die Bildübertragung beendet.')));
    if (rest.length) ws.send(rest);
    socket.resume();
    return () => socket.destroy();
  }

  async function serialChannel(s, ws) {
    let write; const early = []; // typed before the device is ready
    ws.on('message', (d, binary) => { if (!binary) return; if (write) write(d); else early.push(d); });
    const serial = await openSerial(s.target);
    write = (d) => serial.write(d);
    early.forEach(write);
    serial.on('data', (d) => ws.send(d));
    serial.on('close', (e) => ws.fail(e));
    return () => serial.close();
  }

  async function runChannel(open, s, ws) {
    s.channels.add(ws);
    ws.on('error', () => {});
    ws.fail = (e) => {
      if (ws.readyState !== ws.OPEN) return;
      if (e) ws.send(JSON.stringify({ error: { code: e.code ?? 'INTERNAL', message: e.message } }));
      ws.close();
    };
    let stop = null;
    ws.on('close', () => { s.channels.delete(ws); stop?.(); });
    try {
      stop = await open(s, ws);
      if (ws.readyState !== ws.OPEN) stop();
    } catch (e) { ws.fail(e); }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => { console.error(e); if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    const s = sessions.get(url.searchParams.get('session'));
    const open = Object.hasOwn(CHANNELS, url.pathname) && CHANNELS[url.pathname];
    // Browsers always send Origin for WebSockets, so it is required here.
    const problem = !trustedOrigin(req) || !req.headers.origin ? '403 Forbidden' : !loggedIn(req) ? '401 Unauthorized' : !open || !s ? '404 Not Found' : null;
    if (problem) return socket.end(`HTTP/1.1 ${problem}\r\nConnection: close\r\n\r\n`);
    sockets.handleUpgrade(req, socket, head, (ws) => runChannel(open, s, ws));
  });
  server.listen(port, address);
  await once(server, 'listening');
  const actual = server.address().port;
  cookieName = `intlremote_${actual}`;
  allowedHosts = [`127.0.0.1:${actual}`, `localhost:${actual}`];

  let closing = null;
  function close() {
    closing ??= (async () => {
      [...sessions.values()].forEach(disconnect);
      sockets.clients.forEach((c) => c.terminate());
      server.closeAllConnections();
      await new Promise((r) => { server.close(r); });
    })();
    return closing;
  }

  return {
    port: actual,
    address: server.address().address,
    url: `http://127.0.0.1:${actual}/?key=${key}`,
    close,
  };
}
