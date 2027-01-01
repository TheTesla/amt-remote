import net from 'node:net';
import tlsModule from 'node:tls';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { serveScreen } from './screen.js';

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const lstr = (s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)]);

/** Reads an exact number of bytes at a time from a socket. */
export class Reader {
  #buf = Buffer.alloc(0); #want = null; #ended = false;
  constructor(socket) {
    socket.on('data', (d) => { this.#buf = Buffer.concat([this.#buf, d]); this.#check(); });
    socket.on('close', () => { this.#ended = true; this.#check(); });
  }
  #check() {
    if (!this.#want) return;
    const { n, resolve, reject } = this.#want;
    if (this.#buf.length >= n) { this.#want = null; const out = this.#buf.subarray(0, n); this.#buf = this.#buf.subarray(n); resolve(out); }
    else if (this.#ended) { this.#want = null; reject(new Error('closed')); }
  }
  read(n) { return new Promise((resolve, reject) => { this.#want = { n, resolve, reject }; this.#check(); }); }
}

/** Simulates the redirection port (16994) with serial, screen and drive channels. */
export async function startRedirection({ port = 0, user = 'admin', password = 'P@ssw0rd', tls, refuse = {}, chunk = 0, mute = false, onDrive, screen } = {}) {
  const dev = { serialInput: '', serialDelay: 0, screens: 0, consoles: 0, drives: 0, failScreens: 0, largestSerialMessage: 0, keepAlives: 0, refuse, input: [], sockets: new Set() };
  dev.dropAll = () => dev.sockets.forEach((s) => s.destroy());

  async function session(socket) {
    dev.sockets.add(socket);
    socket.on('close', () => dev.sockets.delete(socket));
    socket.on('error', () => {});
    if (mute) return;
    const r = new Reader(socket);
    const send = (...parts) => {
      const b = Buffer.concat(parts.map((p) => Buffer.from(p)));
      if (!chunk) return socket.write(b);
      for (let i = 0; i < b.length; i += chunk) socket.write(b.subarray(i, i + chunk));
    };
    const type = (await r.read(8)).subarray(4).toString().trim();
    const refused = dev.refuse[type === 'KVMR' ? 'KVM' : type];
    send([0x11, refused ?? 0, 0, 0, 0, 1, 0, 9, 1, 0x57, 1, 0, 0]);
    if (refused) return;

    const realm = 'Digest:E0A0'; const nonce = crypto.randomBytes(8).toString('hex');
    for (;;) {
      const head = await r.read(9);
      const body = await r.read(head.readUInt32LE(5));
      if (head[4] === 0) { send([0x14, 0, 0, 0, 0], u32(3), [4, 3, 1]); continue; }
      const f = [];
      for (let p = 0; p < body.length; p += body[p] + 1) f.push(body.subarray(p + 1, p + 1 + body[p]).toString());
      const challenge = Buffer.concat([lstr(realm), lstr(nonce), lstr('auth')]);
      if (!f[1]) { send([0x14, 1, 0, 0, 4], u32(challenge.length), challenge); continue; }
      const [u, , n, uri, cnonce, nc, digest] = f;
      const expect = md5(`${md5(`${user}:${realm}:${password}`)}:${nonce}:${nc}:${cnonce}:auth:${md5(`POST:${uri}`)}`);
      if (u !== user || n !== nonce || digest !== expect) { send([0x14, 1, 0, 0, 4], u32(challenge.length), challenge); continue; }
      send([0x14, 0, 0, 0, 4], u32(0));
      break;
    }

    if (type === 'SOL') {
      dev.consoles++;
      socket.on('close', () => { dev.consoles--; });
      return serial(r, send);
    }
    if (type === 'KVMR') {
      if (dev.failScreens > 0) { dev.failScreens--; return socket.destroy(); } // like a PC that was just switched on
      await r.read(8);
      send([0x41, 0, 0, 0, 0, 0, 0, 0]);
      dev.screens++;
      socket.on('close', () => { dev.screens--; });
      return serveScreen(r, send, dev, screen);
    }
    if (type === 'IDER') {
      dev.drives++;
      socket.on('close', () => { dev.drives--; });
      return onDrive?.(r, send, socket);
    }
  }

  async function serial(r, send) {
    let seq = 0;
    const print = (s) => { const b = Buffer.from(s, 'latin1'); send([0x2a, 0, 0, 0], u32(seq++), [b.length & 255, b.length >> 8], b); };
    await r.read(24);
    if (dev.serialDelay) await new Promise((done) => { setTimeout(done, dev.serialDelay); });
    send([0x21, 0, 0, 0], u32(seq++), Buffer.alloc(15));
    const lines = await r.read(14); // control lines
    if (lines[0] !== 0x27) throw new Error(`unexpected serial message ${lines[0]}`);
    send([0x29, 0, 0, 0], u32(seq++), [3, 0]);
    send([0x2b, 0, 0, 0], u32(seq++));
    print('\x1b[2J\x1b[H\x1b[1;32mAMT-Simulator\x1b[0m\r\nsim login: ');
    for (;;) {
      const head = await r.read(8);
      if (head[0] === 0x2b) { dev.keepAlives++; continue; }
      if (head[0] === 0x28) {
        const len = (await r.read(2)).readUInt16LE(0);
        const text = (await r.read(len)).toString('latin1');
        dev.largestSerialMessage = Math.max(dev.largestSerialMessage, len);
        dev.serialInput += text;
        print(text.replace(/\r/g, '\r\nsim login: '));
      } else throw new Error(`unexpected serial message ${head[0]}`);
    }
  }

  const accept = (s) => session(s).catch(() => s.destroy());
  const server = tls ? tlsModule.createServer(tls, accept) : net.createServer(accept);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  dev.port = server.address().port;
  dev.close = () => { dev.dropAll(); return new Promise((res) => server.close(res)); };
  return dev;
}
