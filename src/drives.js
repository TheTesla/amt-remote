import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { openFolder } from './iso.js';
import { openRedirection } from './redirection.js';
import { atapi, CD, FLOPPY, SECTOR, MEDIUM_ERROR } from './atapi.js';
import { AmtError } from './errors.js';

const MAX_CHUNK = 8192;
const START = { now: 0x18, reboot: 0x08 };
const u16 = (n) => [n & 255, n >> 8 & 255];

/** Opens an image read-only. For the CD drive it may also be a folder. */
export async function openImage(file, device) {
  let handle;
  try {
    const stat = await fs.stat(file);
    const folder = stat.isDirectory() && device === CD;
    if (!folder && !stat.isFile()) throw new AmtError('IMAGE', `„${file}“ ist keine Datei.`);
    if (!folder && !stat.size) throw new AmtError('IMAGE', `„${file}“ ist leer.`);
    if (!folder) handle = await fs.open(file, 'r');
    const source = folder ? await openFolder(file) : { name: path.basename(file), size: stat.size, read: (block, at) => handle.read(block, 0, block.length, at), close: () => handle.close() };
    return { source, name: source.name, size: source.size, sectors: Math.ceil(source.size / SECTOR[device]), bytesRead: 0 };
  } catch (e) {
    await handle?.close();
    if (e instanceof AmtError) throw e;
    throw new AmtError('IMAGE', e.code === 'ENOENT' ? `„${file}“ gibt es nicht.` : `„${file}“ lässt sich nicht öffnen (${e.code}).`);
  }
}

/** IDE redirection session. Events: close(Error|null). */
class DriveSession extends EventEmitter {
  #socket; #images; #buf = Buffer.alloc(0); #in = 0; #out = 0; #chunk = MAX_CHUNK; #closed = false;
  #work = Promise.resolve(); #epoch = 0; #opened; #start; #timer; #usb;

  constructor(socket, images, { start, usb, keepAlive }) {
    super();
    this.#usb = usb;
    this.#socket = socket;
    this.#images = images;
    this.#start = START[start];
    this.opened = new Promise((resolve, reject) => { this.#opened = { resolve, reject }; });
    this.opened.catch(() => {});
    socket.on('data', (d) => this.feed(d));
    socket.on('close', () => this.close(new AmtError('CONNECTION', 'Laufwerke: Das Gerät hat die Verbindung beendet.')));
    socket.on('error', () => {});
    // receive timeout 30 s, no send timeout, heartbeat 20 s, protocol version 1
    this.#send(0x40, [...u16(30000), ...u16(0), ...u16(20000), 1, 0, 0, 0]);
    // AMT ends the session when it hears nothing for the receive timeout, e.g. while nobody reads.
    this.#timer = setInterval(() => this.#send(0x44), keepAlive);
  }

  get stats() {
    const of = (i) => i && { name: i.name, size: i.size, bytesRead: i.bytesRead };
    return { cd: of(this.#images[CD]), floppy: of(this.#images[FLOPPY]) };
  }

  close(error = null) {
    if (this.#closed) return;
    if (!error) this.#send(0x42); // orderly end
    this.#closed = true;
    clearInterval(this.#timer);
    this.#epoch++;
    this.#socket.end();
    setTimeout(() => this.#socket.destroy(), 500).unref();
    this.#work.finally(() => Object.values(this.#images).forEach((i) => i?.source.close().catch(() => {})));
    this.#opened.reject(error ?? new AmtError('CLOSED', 'Laufwerke getrennt.'));
    this.emit('close', error);
  }

  #send(type, body = [], flags = 0) {
    if (this.#closed) return true;
    const head = Buffer.from([type, 0, 0, flags, 0, 0, 0, 0]);
    head.writeUInt32LE(this.#out++ >>> 0, 4);
    return this.#socket.write(Buffer.concat([head, Buffer.from(body)]));
  }

  feed(chunk) {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    while (this.#buf.length >= 8 && !this.#closed) {
      const size = this.#size(this.#buf);
      if (!size) return this.close(new AmtError('PROTOCOL', `Laufwerke: Unerwartete Nachricht (0x${this.#buf[0].toString(16)}).`));
      if (this.#buf.length < size) return;
      const m = this.#buf.subarray(0, size);
      this.#buf = this.#buf.subarray(size);
      if (m.readUInt32LE(4) !== this.#in++) return this.close(new AmtError('PROTOCOL', 'Laufwerke: Nachrichten in falscher Reihenfolge.'));
      this.#handle(m);
    }
  }

  #size(b) {
    switch (b[0]) {
      case 0x41: return b.length < 30 ? Infinity : 30 + b[29];
      case 0x43: case 0x44: case 0x45: case 0x4b: return 8;
      case 0x46: return 9;
      case 0x49: return 13;
      case 0x4a: return 11;
      case 0x50: return 28;
      case 0x53: return b.length < 14 ? Infinity : 14 + b.readUInt16LE(9);
      default: return 0;
    }
  }

  #handle(m) {
    switch (m[0]) {
      case 0x41:
        if (m[1]) return this.close(new AmtError('CHANNEL', `Laufwerke: Das Gerät lehnt ab (Status ${m[1]}).`));
        this.#chunk = Math.min(MAX_CHUNK, m.readUInt16LE(16) || MAX_CHUNK);
        return this.#send(0x48, [3, this.#start | 1, 0, 0, 0]);
      case 0x49:
        if (m[8] !== 3) return;
        if (m.readUInt32LE(9) !== 1) return this.close(new AmtError('CHANNEL', 'Laufwerke: Das Gerät konnte die Laufwerke nicht einschalten.'));
        return this.#opened.resolve();
      case 0x43: return this.close(new AmtError('CONNECTION', 'Laufwerke: Sitzung vom Gerät beendet.'));
      case 0x44: return this.#send(0x45);
      case 0x46: // the PC was reset: drop running reads, acknowledge once they have stopped
        this.#epoch++;
        return this.#enqueue(() => this.#send(0x47));
      case 0x50: {
        const device = m[14] & 0x10 ? CD : FLOPPY;
        const dma = !!(m[9] & 1);
        const cdb = Buffer.from(m.subarray(16, 28));
        const epoch = this.#epoch;
        return this.#enqueue(() => this.#command(device, cdb, dma, epoch));
      }
      // 0x45 pong, 0x4a error notice, 0x4b heartbeat, 0x53 write data (writes are refused up front)
    }
  }

  #enqueue(job) {
    this.#work = this.#work.then(job).catch((e) => this.close(new AmtError('INTERNAL', `Laufwerke: ${e.message}`)));
  }

  async #command(device, cdb, dma, epoch) {
    if (epoch !== this.#epoch) return;
    const image = this.#images[device];
    const reply = atapi(device, cdb, image?.sectors ?? 0, this.#usb);
    if (reply.kind === 'good') return this.#status(device);
    if (reply.kind === 'error') return this.#status(device, reply);
    if (reply.kind === 'data') return this.#data(device, reply.data, true, dma);

    const sector = SECTOR[device];
    const end = (reply.lba + reply.count) * sector;
    for (let at = reply.lba * sector; at < end;) {
      const block = Buffer.alloc(Math.min(this.#chunk, end - at)); // zero-filled, so a short last sector is padded
      try {
        await image.source.read(block, at);
      } catch {
        if (epoch === this.#epoch) this.#status(device, MEDIUM_ERROR);
        return;
      }
      if (epoch !== this.#epoch) return;
      at += block.length;
      image.bytesRead += block.length;
      if (!this.#data(device, block, at >= end, dma)) await this.#drained();
    }
  }

  #drained() {
    return new Promise((resolve) => {
      const done = () => { this.#socket.off('drain', done); this.#socket.off('close', done); resolve(); };
      if (this.#closed || this.#socket.destroyed) return resolve();
      this.#socket.on('drain', done);
      this.#socket.on('close', done);
    });
  }

  /** Register block that ends a command: mask, error, reason, 3 unused, drive, status. */
  #status(device, e) {
    const registers = e ? [0x87, e.sense << 4, 3, 0, 0, 0, device, 0x51, e.sense, e.asc, e.asq] : [0xc5, 0, 3, 0, 0, 0, device, 0x50, 0, 0, 0];
    this.#send(0x51, [...Array(12).fill(0), ...registers], 2);
  }

  #data(device, data, last, dma) {
    const head = [0, ...u16(data.length), 0,
      dma ? 0xb4 : 0xb5, 0, 2, 0, ...u16(dma ? 0 : data.length), device, 0x58,
      ...(last ? [0x85, 0, 3, 0, 0, 0, device, 0x50] : Array(8).fill(0)), 0, 0, 0, 0, 0, 0];
    return this.#send(0x54, Buffer.concat([Buffer.from(head), data]), (last ? 2 : 0) | (dma ? 1 : 0));
  }
}

/**
 * Presents a CD (image or folder) and/or a floppy image to the PC. start: 'now' or 'reboot' (appears at the next start).
 * usb: the PC sees the drives over USB instead of IDE, from AMT 11 on.
 */
export async function openDrives(target, { cd, floppy, start = 'now', usb = false }) {
  if (!cd && !floppy) throw new AmtError('IMAGE', 'Kein Image ausgewählt.');
  const images = {};
  try {
    if (cd) images[CD] = await openImage(cd, CD);
    if (floppy) images[FLOPPY] = await openImage(floppy, FLOPPY);
    const { socket, rest } = await openRedirection(target, 'IDER');
    const session = new DriveSession(socket, images, { start, usb, keepAlive: target.keepAlive ?? 8000 });
    if (rest.length) session.feed(rest);
    socket.resume();
    const timer = setTimeout(() => session.close(new AmtError('TIMEOUT', 'Laufwerke: Das Gerät antwortet nicht.')), target.timeout ?? 15000);
    try { await session.opened; } finally { clearTimeout(timer); }
    return session;
  } catch (e) {
    await Promise.allSettled(Object.values(images).map((i) => i.source.close()));
    throw e;
  }
}
