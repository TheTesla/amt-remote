import { EventEmitter } from 'node:events';
import { openRedirection } from './redirection.js';
import { AmtError } from './errors.js';

const MAX_INPUT = 1000;
const u16 = (n) => [n & 255, n >> 8];

/** Serial-over-LAN session. Events: data(Buffer), close(Error|null). */
class SerialSession extends EventEmitter {
  #socket; #buf = Buffer.alloc(0); #seq = 1; #timer = null; #closed = false; #ready;

  constructor(socket, keepAlive) {
    super();
    this.#socket = socket;
    this.opened = new Promise((resolve, reject) => { this.#ready = { resolve, reject }; });
    this.opened.catch(() => {});
    socket.on('data', (d) => this.feed(d));
    socket.on('close', () => this.close(new AmtError('CONNECTION', 'Serielle Konsole: Das Gerät hat die Verbindung beendet.')));
    socket.on('error', () => {});
    // buffer size, send timeout, overflow timeout, receive timeout, flush timeout, heartbeat
    this.#send(0x20, [...u16(10000), ...u16(100), ...u16(0), ...u16(10000), ...u16(100), ...u16(0), 0, 0, 0, 0]);
    this.#timer = setInterval(() => this.#send(0x2b), keepAlive);
  }

  #send(type, body = []) {
    const head = Buffer.from([type, 0, 0, 0, 0, 0, 0, 0]);
    head.writeUInt32LE(this.#seq++, 4);
    if (!this.#closed) this.#socket.write(Buffer.concat([head, Buffer.from(body)]));
  }

  write(data) {
    for (let i = 0; i < data.length; i += MAX_INPUT) {
      const part = data.subarray(i, i + MAX_INPUT);
      this.#send(0x28, Buffer.concat([Buffer.from(u16(part.length)), part]));
    }
  }

  feed(chunk) {
    this.#buf = Buffer.concat([this.#buf, chunk]);
    while (this.#buf.length && !this.#closed) {
      const b = this.#buf;
      let size;
      if (b[0] === 0x21) size = 23;
      else if (b[0] === 0x29) size = 10;
      else if (b[0] === 0x2b) size = 8;
      else if (b[0] === 0x2a) size = b.length < 10 ? Infinity : 10 + b.readUInt16LE(8);
      else if (b[0] === 0x23) return this.close(new AmtError('CONNECTION', 'Serielle Konsole: Sitzung vom Gerät beendet.'));
      else return this.close(new AmtError('PROTOCOL', `Serielle Konsole: Unerwartete Nachricht (0x${b[0].toString(16)}).`));
      if (b[0] === 0x21 && b[1]) return this.close(new AmtError('CHANNEL', `Serielle Konsole: Das Gerät lehnt ab (Status ${b[1]}).`));
      if (b.length < size) return;
      if (b[0] === 0x21) {
        this.#send(0x27, [0, 0, 0x1b, 0, 0, 0]); // raise DTR/RTS
        this.#ready.resolve();
      } else if (b[0] === 0x2a) this.emit('data', Buffer.from(b.subarray(10, size)));
      this.#buf = b.subarray(size);
    }
  }

  close(error = null) {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    this.#socket.destroy();
    this.#ready.reject(error ?? new AmtError('CLOSED', 'Serielle Konsole geschlossen.'));
    this.emit('close', error);
  }
}

/** Opens the serial console. Output that arrives before a listener is attached is not lost. */
export async function openSerial({ keepAlive = 2000, ...target }) {
  const { socket, rest } = await openRedirection(target, 'SOL');
  const session = new SerialSession(socket, keepAlive);
  const early = [];
  const hold = (d) => early.push(d);
  session.on('data', hold);
  if (rest.length) session.feed(rest);
  socket.resume();
  await session.opened;
  session.on('newListener', function replay(event, listener) {
    if (event !== 'data') return;
    session.off('newListener', replay);
    session.off('data', hold);
    queueMicrotask(() => early.forEach((d) => listener(d)));
  });
  return session;
}
