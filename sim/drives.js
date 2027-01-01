/** Plays the host side of IDE redirection: sends ATAPI commands and collects the answers. */
export class DriveHost {
  #r; #send; #out = 0; #in = 0; #waiting = []; #seen = []; #opts; #socket;
  constructor(reader, send, socket, { readBuffer = 8192, idleLimit = 30000 } = {}) {
    this.#r = reader; this.#send = send; this.#socket = socket; this.#opts = { readBuffer, idleLimit };
  }

  #msg(type, body = []) {
    const h = Buffer.from([type, 0, 0, 0, 0, 0, 0, 0]);
    h.writeUInt32LE(this.#out++, 4);
    this.#send(h, body);
  }

  async run() {
    for (;;) {
      const idle = setTimeout(() => this.#socket.destroy(), this.#opts.idleLimit);
      const head = await this.#r.read(8).finally(() => clearTimeout(idle));
      if (head.readUInt32LE(4) !== this.#in++) throw new Error('sequence');
      let body = Buffer.alloc(0);
      switch (head[0]) {
        case 0x40: {
          await this.#r.read(10);
          const b = Buffer.alloc(22);
          b.writeUInt16LE(this.#opts.readBuffer, 8); b.writeUInt16LE(8192, 10);
          this.#msg(0x41, b);
          break;
        }
        case 0x48: {
          const kind = (await this.#r.read(1))[0];
          if (kind === 3) { this.startMode = (await this.#r.read(4)).readUInt32LE(0); this.#msg(0x49, [3, 1, 0, 0, 0]); }
          break;
        }
        case 0x43: case 0x42: return;
        case 0x44: this.#msg(0x45); break;
        case 0x45: case 0x47: case 0x4b: break;
        case 0x51: body = await this.#r.read(23); break;
        case 0x54: body = await this.#r.read(26); body = Buffer.concat([body, await this.#r.read(body.readUInt16LE(1))]); break;
        default: throw new Error(`unexpected drive message ${head[0]}`);
      }
      const m = { type: head[0], last: !!(head[3] & 2), dma: !!(head[3] & 1), body };
      const i = this.#waiting.findIndex((w) => w.types.includes(m.type));
      if (i >= 0) this.#waiting.splice(i, 1)[0].resolve(m); else this.#seen.push(m);
    }
  }

  expect(...types) {
    const i = this.#seen.findIndex((m) => types.includes(m.type));
    if (i >= 0) return Promise.resolve(this.#seen.splice(i, 1)[0]);
    return new Promise((resolve) => this.#waiting.push({ types, resolve }));
  }

  ping() { this.#msg(0x44); }
  reset() { this.#msg(0x46, [1]); this.#seen = this.#seen.filter((m) => m.type !== 0x54 && m.type !== 0x51); this.resetting = true; }
  fire(device, cdb, dma = false) { this.#msg(0x50, [0, dma ? 1 : 0, 0, 0, 0, 0, device, 0xa0, ...cdb]); }

  async command(device, cdb, dma = false) {
    if (this.resetting) { this.#seen = []; this.resetting = false; }
    this.fire(device, cdb, dma);
    const parts = [];
    for (;;) {
      const m = await this.expect(0x51, 0x54);
      if (m.type === 0x51) {
        const [mask, error, , , , , drive, status, sense, asc, asq] = m.body.subarray(12);
        if (drive !== device) throw new Error('wrong drive');
        if (!(status & 1)) return { ok: true, data: Buffer.concat(parts) };
        if (error !== sense << 4 || !(mask & 2)) throw new Error('inconsistent error registers');
        return { ok: false, sense: [sense, asc, asq] };
      }
      if (m.dma !== dma || m.body[4] !== (dma ? 0xb4 : 0xb5)) throw new Error('wrong transfer mode');
      parts.push(m.body.subarray(26));
      if (m.last) return { ok: true, data: Buffer.concat(parts), chunks: parts.map((p) => p.length) };
    }
  }
}
