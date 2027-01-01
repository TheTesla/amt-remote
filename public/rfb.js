/** Screen protocol of Intel AMT (RFB 3.8 dialect). No DOM access, so it runs in tests as well. */

const RAW = 0;
const ZRLE = 16;
const DESKTOP_SIZE = 0xffffff21;
const MAX_TILE = 64;

const be16 = (n) => [n >> 8 & 255, n & 255];
const be32 = (n) => [n >>> 24, n >> 16 & 255, n >> 8 & 255, n & 255];

/** Lookup table: device pixel -> RGBA bytes packed in the byte order of this machine. */
function palette(lowColour) {
  const table = new Uint32Array(lowColour ? 256 : 65536);
  const bytes = new Uint8Array(table.buffer);
  for (let v = 0; v < table.length; v++) {
    const [r, g, b] = lowColour
      ? [(v >> 5) * 255 / 7, (v >> 2 & 7) * 255 / 7, (v & 3) * 255 / 3]
      : [(v >> 11) * 255 / 31, (v >> 5 & 63) * 255 / 63, (v & 31) * 255 / 31];
    bytes.set([Math.round(r), Math.round(g), Math.round(b), 255], v * 4);
  }
  return table;
}

export class RfbClient {
  #cb; #buf = new Uint8Array(0); #at = 0; #stage = 'version'; #rects = 0; #bpp; #table; #low;
  #inflater = new Inflater(); #refreshAll = false;

  /** Callbacks: send(bytes), onTile(x, y, w, h, rgba), onResize(w, h), onReady(), onError(message) */
  constructor({ lowColour = false, ...callbacks }) {
    this.#cb = callbacks;
    this.#low = lowColour;
    this.#bpp = lowColour ? 1 : 2;
    this.#table = palette(lowColour);
    this.width = 0;
    this.height = 0;
  }

  get ready() { return this.#stage === 'message' || this.#stage === 'rect'; }
  get stage() { return this.#stage; }

  feed(chunk) {
    if (this.#stage === 'failed') return;
    const rest = this.#buf.length - this.#at;
    const joined = new Uint8Array(rest + chunk.length);
    joined.set(this.#buf.subarray(this.#at));
    joined.set(chunk, rest);
    this.#buf = joined;
    this.#at = 0;
    try {
      while (this.#at < this.#buf.length) {
        const used = this.#step(this.#buf.subarray(this.#at));
        if (!used) return;
        this.#at += used;
      }
    } catch (e) {
      this.#stage = 'failed';
      this.#cb.onError(e instanceof RangeError ? 'Bilddaten sind unvollständig.' : e.message);
    }
  }

  key(keysym, down) {
    if (this.ready) this.#send([4, down ? 1 : 0, 0, 0, ...be32(keysym)]);
  }

  pointer(x, y, buttons) {
    if (!this.ready) return;
    const clamp = (v, max) => Math.max(0, Math.min(max - 1, Math.round(v)));
    this.#send([5, buttons, ...be16(clamp(x, this.width)), ...be16(clamp(y, this.height))]);
  }

  refresh() { if (this.ready) this.#request(false); }

  #send(bytes) { this.#cb.send(Uint8Array.from(bytes)); }
  #request(incremental) { this.#send([3, incremental ? 1 : 0, 0, 0, 0, 0, ...be16(this.width), ...be16(this.height)]); }

  /** Handles one element of the stream. Returns the bytes used, 0 when more data is needed. */
  #step(b) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    switch (this.#stage) {
      case 'version':
        if (b.length < 12) return 0;
        if (String.fromCharCode(...b.subarray(0, 4)) !== 'RFB ') throw new Error('Das Gerät spricht ein unbekanntes Bildprotokoll.');
        this.#send([...'RFB 003.008\n'].map((c) => c.charCodeAt(0)));
        this.#stage = 'security';
        return 12;
      case 'security':
        if (b.length < 1 + b[0]) return 0;
        if (!b[0]) throw new Error('Das Gerät lehnt die Bildübertragung ab.');
        this.#send([1]);
        this.#stage = 'result';
        return 1 + b[0];
      case 'result':
        if (b.length < 4) return 0;
        if (view.getUint32(0)) throw new Error('Das Gerät lehnt die Bildübertragung ab.');
        this.#send([1]);
        this.#stage = 'init';
        return 4;
      case 'init': {
        if (b.length < 24) return 0;
        const size = 24 + view.getUint32(20);
        if (b.length < size) return 0;
        this.#resize(view.getUint16(0), view.getUint16(2));
        // RGB565 is the device default; AMT insists that RAW is among the encodings.
        this.#send([2, 0, 0, 3, ...be32(ZRLE), ...be32(RAW), ...be32(DESKTOP_SIZE)]);
        if (this.#low) this.#send([0, 0, 0, 0, 8, 8, 0, 1, 0, 7, 0, 7, 0, 3, 5, 2, 0, 0, 0, 0]);
        this.#stage = 'message';
        this.#request(false);
        this.#cb.onReady();
        return size;
      }
      case 'message':
        if (b[0] === 0) {
          if (b.length < 4) return 0;
          this.#rects = view.getUint16(2);
          if (this.#rects) this.#stage = 'rect';
          else this.#request(true);
          return 4;
        }
        if (b[0] === 2) return 1;
        if (b[0] === 3) {
          if (b.length < 8) return 0;
          const size = 8 + view.getUint32(4);
          return b.length < size ? 0 : size;
        }
        throw new Error(`Unerwartete Nachricht im Bildkanal (${b[0]}).`);
      case 'rect': {
        const used = this.#rect(b, view);
        if (used && --this.#rects === 0) {
          this.#stage = 'message';
          this.#request(!this.#refreshAll);
          this.#refreshAll = false;
        }
        return used;
      }
    }
    return 0;
  }

  #resize(w, h) {
    this.width = w;
    this.height = h;
    this.#cb.onResize(w, h);
  }

  #rect(b, view) {
    if (b.length < 12) return 0;
    const [x, y, w, h] = [0, 2, 4, 6].map((o) => view.getUint16(o));
    const encoding = view.getUint32(8);
    if (encoding === DESKTOP_SIZE) {
      this.#resize(w, h);
      this.#refreshAll = true;
      return 12;
    }
    if (!w || !h || w > MAX_TILE || h > MAX_TILE) throw new Error(`Ungültige Kachelgröße im Bild (${w} × ${h}).`);
    if (encoding === RAW) {
      const size = 12 + w * h * this.#bpp;
      if (b.length < size) return 0;
      this.#draw(x, y, w, h, b.subarray(12, size), 0);
      return size;
    }
    if (encoding !== ZRLE) throw new Error(`Unbekannte Bildkodierung (${encoding}).`);
    if (b.length < 16) return 0;
    const size = 16 + view.getUint32(12);
    if (b.length < size) return 0;
    let block = b.subarray(16, size);
    // The very first tile starts with a zlib header. No deflate block can begin like that, its padding would not be zero.
    if (block[0] === 0x78 && (block[0] << 8 | block[1]) % 31 === 0) block = block.subarray(2);
    // AMT 9 wraps tiles in stored deflate blocks that stand outside the compressor's history.
    const isStored = block.length > 5 && block[0] === 0 && (block[1] | block[2] << 8) === block.length - 5;
    const tile = isStored ? block.subarray(5) : this.#inflater.inflate(block);
    this.#draw(x, y, w, h, tile.subarray(1), tile[0]);
    return size;
  }

  /** Decodes one tile; kind is the ZRLE sub-encoding, 0 meaning plain pixels. */
  #draw(x, y, w, h, d, kind) {
    const count = w * h;
    const out = new Uint32Array(count);
    const { length } = d;
    let p = 0;
    const byte = () => { if (p >= length) throw new RangeError(); return d[p++]; };
    const pixel = this.#bpp === 2 ? () => this.#table[byte() | byte() << 8] : () => this.#table[byte()];
    const run = () => { let n = 1; let v; do { v = byte(); n += v; } while (v === 255); return n; };
    const fill = (at, n, c) => {
      if (at + n > count) throw new Error('Bilddaten passen nicht in die Kachel.');
      out.fill(c, at, at + n);
      return at + n;
    };

    if (kind === 0) for (let i = 0; i < count; i++) out[i] = pixel();
    else if (kind === 1) out.fill(pixel());
    else if (kind <= 16) {
      const colours = Array.from({ length: kind }, pixel);
      const bits = kind === 2 ? 1 : kind <= 4 ? 2 : 4;
      const mask = (1 << bits) - 1;
      // Rows are padded to whole bytes. Accept an unpadded tile too if its size says so.
      const padded = length - p >= h * Math.ceil(w * bits / 8);
      let value = 0; let left = 0;
      for (let i = 0; i < count; i++) {
        if (padded && i % w === 0) left = 0;
        if (!left) { value = byte(); left = 8; }
        left -= bits;
        out[i] = colours[value >> left & mask] ?? 0;
      }
    } else if (kind === 128) for (let i = 0; i < count;) { const c = pixel(); i = fill(i, run(), c); }
    else if (kind >= 130) {
      const colours = Array.from({ length: kind - 128 }, pixel);
      for (let i = 0; i < count;) { const v = byte(); i = fill(i, v & 128 ? run() : 1, colours[v & 127] ?? 0); }
    } else throw new Error(`Unbekannte Kachelart (${kind}).`);

    this.#cb.onTile(x, y, w, h, new Uint8ClampedArray(out.buffer));
  }
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_BITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_BITS = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const WINDOW = 32768;

function huffman(lengths) {
  const count = new Uint16Array(16);
  for (const l of lengths) count[l]++;
  count[0] = 0;
  const offset = new Uint16Array(16);
  for (let i = 1; i < 16; i++) offset[i] = offset[i - 1] + count[i - 1];
  const symbols = new Uint16Array(lengths.length);
  lengths.forEach((l, s) => { if (l) symbols[offset[l]++] = s; });
  return { count, symbols };
}
const FIXED = [
  huffman(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8))),
  huffman(Array(30).fill(5)),
];

/**
 * Raw deflate decoder that keeps its history between calls. Browsers only offer an asynchronous one,
 * which cannot be used tile by tile. Every call must hold whole blocks (sync flush).
 */
export class Inflater {
  #out = new Uint8Array(WINDOW * 4); #end = 0;

  inflate(input) {
    if (this.#end > WINDOW) { this.#out.copyWithin(0, this.#end - WINDOW, this.#end); this.#end = WINDOW; }
    const start = this.#end;
    let p = 0; let hold = 0; let have = 0;
    const bits = (n) => {
      while (have < n) { if (p >= input.length) throw new RangeError(); hold |= input[p++] << have; have += 8; }
      const v = hold & (1 << n) - 1;
      hold >>>= n; have -= n;
      return v;
    };
    const symbol = ({ count, symbols }) => {
      let code = 0; let first = 0; let index = 0;
      for (let l = 1; l < 16; l++) {
        code |= bits(1);
        if (code - count[l] < first) return symbols[index + code - first];
        index += count[l];
        first = first + count[l] << 1;
        code <<= 1;
      }
      throw new Error('Komprimierte Bilddaten sind beschädigt.');
    };

    for (let last = 0; !last && p < input.length;) {
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        hold = have = 0;
        const size = input[p] | input[p + 1] << 8;
        p += 4;
        if (p + size > input.length) throw new RangeError();
        this.#reserve(size);
        this.#out.set(input.subarray(p, p + size), this.#end);
        this.#end += size;
        p += size;
        continue;
      }
      if (type === 3) throw new Error('Komprimierte Bilddaten sind beschädigt.');
      const [literals, distances] = type === 1 ? FIXED : this.#tables(bits, symbol);
      for (let s; (s = symbol(literals)) !== 256;) {
        this.#reserve(258);
        if (s < 256) { this.#out[this.#end++] = s; continue; }
        const size = LENGTH_BASE[s - 257] + bits(LENGTH_BITS[s - 257]);
        const d = symbol(distances);
        const from = this.#end - DIST_BASE[d] - bits(DIST_BITS[d]);
        if (!(from >= 0)) throw new Error('Komprimierte Bilddaten sind beschädigt.');
        for (let i = 0; i < size; i++) this.#out[this.#end + i] = this.#out[from + i];
        this.#end += size;
      }
    }
    return this.#out.slice(start, this.#end);
  }

  #tables(bits, symbol) {
    const literals = bits(5) + 257; const distances = bits(5) + 1; const codes = bits(4) + 4;
    const order = Array(19).fill(0);
    for (let i = 0; i < codes; i++) order[CODE_ORDER[i]] = bits(3);
    const code = huffman(order);
    const lengths = [];
    while (lengths.length < literals + distances) {
      const s = symbol(code);
      if (s < 16) lengths.push(s);
      else {
        const [value, n] = s === 16 ? [lengths.at(-1) ?? 0, 3 + bits(2)] : s === 17 ? [0, 3 + bits(3)] : [0, 11 + bits(7)];
        for (let i = 0; i < n; i++) lengths.push(value);
      }
    }
    return [huffman(lengths.slice(0, literals)), huffman(lengths.slice(literals, literals + distances))];
  }

  #reserve(n) {
    if (this.#end + n <= this.#out.length) return;
    const bigger = new Uint8Array(Math.max(this.#out.length * 2, this.#end + n));
    bigger.set(this.#out.subarray(0, this.#end));
    this.#out = bigger;
  }
}

const KEYS = {
  Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, NumpadEnter: 0xff0d, Escape: 0xff1b, Delete: 0xffff, Insert: 0xff63,
  Home: 0xff50, End: 0xff57, PageUp: 0xff55, PageDown: 0xff56, ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  ShiftLeft: 0xffe1, ShiftRight: 0xffe2, ControlLeft: 0xffe3, ControlRight: 0xffe4, AltLeft: 0xffe9, AltRight: 0xffea,
  MetaLeft: 0xffe7, MetaRight: 0xffe8, OSLeft: 0xffe7, OSRight: 0xffe8, ContextMenu: 0xff67,
  CapsLock: 0xffe5, NumLock: 0xff7f, ScrollLock: 0xff14, Pause: 0xff13, PrintScreen: 0xff61,
  Space: 0x20, Quote: 0x27, Comma: 0x2c, Minus: 0x2d, Period: 0x2e, Slash: 0x2f, Semicolon: 0x3b, Equal: 0x3d,
  BracketLeft: 0x5b, Backslash: 0x5c, IntlHash: 0x5c, BracketRight: 0x5d, Backquote: 0x60,
  IntlBackslash: 0x17170056, // extra key of European keyboards, an Intel extension
  NumpadMultiply: 0xffaa, NumpadAdd: 0xffab, NumpadSubtract: 0xffad, NumpadDivide: 0xffaf, NumpadDecimal: 0x2e,
};

/**
 * AMT turns keysyms back into US key positions. Sending the US symbol of the pressed position makes
 * the remote PC's own layout decide the character, so German keyboards work on both ends.
 */
export function keysymFor({ code = '', shiftKey }) {
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3) + (shiftKey ? 0 : 32);
  if (/^(Digit|Numpad)\d$/.test(code)) return code.charCodeAt(code.length - 1);
  if (/^F([1-9]|1[0-2])$/.test(code)) return 0xffbd + Number(code.slice(1));
  return KEYS[code];
}
