import fs from 'node:fs/promises';
import path from 'node:path';
import { AmtError } from './errors.js';

/*
 * Presents a folder as a CD (ISO 9660 with short names, Joliet with long ones). Only the directories are kept in memory;
 * contents are read from the files when the PC asks for them. rust/src/iso.rs lays out the same bytes.
 */
const SECTOR = 2048;
const MAX_ENTRIES = 20000;
const MAX_NAME = 103;
const MAX_FILE = 2 ** 32;

const fail = (message) => new AmtError('IMAGE', message);
const sectorsOf = (bytes) => Math.ceil(bytes / SECTOR);
const wide = (s) => Buffer.from(s, 'utf16le').swap16();
const byName = (key) => (a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);

/** First name that is still free. variant(n) gives the n-th alternative. */
function free(taken, name, variant) {
  let n = 0;
  let result = name;
  while (taken.has(result)) result = variant(++n);
  taken.add(result);
  return result;
}
function split(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? [name.slice(0, dot), name.slice(dot + 1)] : [name, ''];
}
const plain = (s) => s.replace(/[a-z]/g, (c) => c.toUpperCase()).replace(/[^A-Z0-9_]/gu, '_');

/** Gives every entry its long name (Joliet) and its short name (8.3). */
function nameEntries(entries) {
  const allowed = (e) => e.name.replace(/[*/:;?\\\x00-\x1f]/g, '_');
  entries.sort(byName('name'));
  const taken = new Set(entries.filter((e) => allowed(e) === e.name).map((e) => e.name));
  for (const e of entries) {
    const name = allowed(e);
    const [stem, ext] = split(name);
    e.long = name === e.name ? name : free(taken, name, (n) => `${stem}~${n}${ext && `.${ext}`}`);
    if (e.long.length > MAX_NAME) throw fail(`„${e.name}“ hat einen zu langen Namen. Auf einer CD sind höchstens ${MAX_NAME} Zeichen möglich.`);
  }
  entries.sort(byName('long'));
  const short = new Set();
  for (const e of entries) {
    const [stem, ext] = e.entries ? [plain(e.long), ''] : split(e.long).map(plain);
    const end = e.entries ? '' : `.${ext.slice(0, 3)}`;
    e.short = free(short, stem.slice(0, 8) + end, (n) => stem.slice(0, 8 - `${n}`.length) + n + end);
  }
}

/** Collects folders and files. Links to folders are left out, because they can lead in circles. */
async function scan(dir, count) {
  const unreadable = (what) => (e) => { throw fail(`„${what}“ lässt sich nicht öffnen (${e.code}).`); };
  const entries = [];
  for (const d of await fs.readdir(dir, { withFileTypes: true }).catch(unreadable(dir))) {
    const full = path.join(dir, d.name);
    const stat = await fs.stat(full).catch((e) => (d.isSymbolicLink() ? null : unreadable(full)(e)));
    if (!stat || !(stat.isFile() || (stat.isDirectory() && !d.isSymbolicLink()))) continue;
    if (++count.entries > MAX_ENTRIES) throw fail(`Der Ordner enthält zu viele Dateien (mehr als ${MAX_ENTRIES.toLocaleString('de')}).`);
    const entry = { name: d.name, path: full, time: stat.mtimeMs, size: 0 };
    if (stat.isDirectory()) entry.entries = await scan(full, count);
    else {
      if (stat.size >= MAX_FILE) throw fail(`„${d.name}“ ist zu groß. Dateien auf einer CD müssen kleiner als 4 GB sein.`);
      await fs.access(full, fs.constants.R_OK).catch(unreadable(full));
      entry.size = stat.size;
    }
    entries.push(entry);
  }
  nameEntries(entries);
  return entries;
}

const both16 = (b, at, v) => { b.writeUInt16LE(v, at); b.writeUInt16BE(v, at + 2); };
const both32 = (b, at, v) => { b.writeUInt32LE(v, at); b.writeUInt32BE(v, at + 4); };
const date = (ms) => new Date(Math.min(Math.max(Math.floor(ms / 1000), 0), 0xffffffff) * 1000);

/** Directory record. name is a Buffer. */
function record(name, { start, size, time }, isFolder) {
  const b = Buffer.alloc(33 + name.length + (name.length % 2 ? 0 : 1));
  const d = date(time);
  b[0] = b.length;
  both32(b, 2, start);
  both32(b, 10, size);
  b.set([d.getUTCFullYear() - 1900, d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), 0, isFolder ? 2 : 0], 18);
  both16(b, 28, 1);
  b[32] = name.length;
  name.copy(b, 33);
  return b;
}

/** One of the two directory trees over the same files. places holds the position of each folder in this tree. */
class Tree {
  constructor(root, key, encode) {
    this.key = key;
    this.encode = encode;
    this.places = new Map([[root, { parent: root }]]);
    this.folders = [root];
    for (const f of this.folders) { // grows while it runs: one level after the other
      for (const e of this.#sorted(f)) if (e.entries) { this.places.set(e, { parent: f }); this.folders.push(e); }
    }
    this.pathSize = this.folders.reduce((n, f) => { const l = this.#name(f).length; return n + 8 + l + l % 2; }, 0);
  }

  // Short names compare by stem, then extension; the dot would sort wrongly.
  #sorted(f) { return this.key === 'long' ? f.entries : [...f.entries].sort((a, b) => { const [x, y] = [a, b].map((e) => e.short.replace('.', '\0')); return x < y ? -1 : x > y ? 1 : 0; }); }
  #name(f) { return f === this.folders[0] ? Buffer.from([0]) : this.encode(f[this.key]); }

  /** Contents of a folder; records do not cross sectors. */
  #records(f) {
    const at = (x) => ({ start: 0, size: 0, ...this.places.get(x), time: x.time });
    const list = [record(Buffer.from([0]), at(f), true), record(Buffer.from([1]), at(this.places.get(f).parent), true)];
    for (const e of this.#sorted(f)) list.push(e.entries ? record(this.encode(e[this.key]), at(e), true) : record(this.encode(`${e[this.key]};1`), e, false));
    const parts = [];
    let used = 0;
    for (const r of list) {
      const room = SECTOR - used % SECTOR;
      if (r.length > room) { parts.push(Buffer.alloc(room)); used += room; }
      parts.push(r);
      used += r.length;
    }
    parts.push(Buffer.alloc(sectorsOf(used) * SECTOR - used));
    return Buffer.concat(parts);
  }

  /** Assigns positions from sector `at` on and returns the next free one. */
  place(at) {
    for (const f of this.folders) {
      const size = this.#records(f).length;
      Object.assign(this.places.get(f), { start: at, size });
      at += size / SECTOR;
    }
    return at;
  }

  write(b) { for (const f of this.folders) this.#records(f).copy(b, this.places.get(f).start * SECTOR); }

  pathTable(big) {
    const number = new Map(this.folders.map((f, i) => [f, i + 1]));
    return Buffer.concat(this.folders.map((f) => {
      const name = this.#name(f);
      const { start, parent } = this.places.get(f);
      const r = Buffer.alloc(8 + name.length + name.length % 2);
      r[0] = name.length;
      if (big) { r.writeUInt32BE(start, 2); r.writeUInt16BE(number.get(parent), 6); } else { r.writeUInt32LE(start, 2); r.writeUInt16LE(number.get(parent), 6); }
      name.copy(r, 8);
      return r;
    }));
  }

  rootRecord() { const [root] = this.folders; return record(Buffer.from([0]), { ...this.places.get(root), time: root.time }, true); }
}

function descriptor(type, tree, label, tables, sectors, time) {
  const b = Buffer.alloc(SECTOR);
  const blank = type === 2 ? wide(' '.repeat(1024)) : Buffer.alloc(SECTOR, ' ');
  for (const [at, length] of [[8, 64], [190, 512], [702, 36], [739, 36], [776, 36]]) blank.copy(b, at, 0, length);
  b.set([type, ...Buffer.from('CD001'), 1]);
  tree.encode(label).copy(b, 40);
  both32(b, 80, sectors);
  if (type === 2) b.write('%/E', 88); // Joliet, UCS-2 level 3
  both16(b, 120, 1);
  both16(b, 124, 1);
  both16(b, 128, SECTOR);
  both32(b, 132, tree.pathSize);
  b.writeUInt32LE(tables[0], 140);
  b.writeUInt32BE(tables[1], 148);
  tree.rootRecord().copy(b, 156);
  const stamp = `${date(time).toISOString().replace(/\D/g, '').slice(0, 14)}00`;
  for (const [at, text] of [[813, stamp], [830, stamp], [847, '0'.repeat(16)], [864, stamp]]) b.write(text, at);
  b[881] = 1;
  return b;
}

/** Opens a folder as CD image. */
export async function openFolder(dir) {
  const stat = await fs.stat(dir).catch((e) => { throw fail(`„${dir}“ lässt sich nicht öffnen (${e.code}).`); });
  const root = { entries: await scan(dir, { entries: 0 }), time: stat.mtimeMs };
  const name = path.basename(path.resolve(dir)) || 'CD';
  const trees = [new Tree(root, 'short', (s) => Buffer.from(s, 'latin1')), new Tree(root, 'long', wide)];

  let next = 19; // after 16 unused sectors and three descriptors
  const tables = trees.map((t) => [0, 1].map(() => { const at = next; next += sectorsOf(t.pathSize); return at; }));
  for (const t of trees) next = t.place(next);
  const head = next * SECTOR;
  const files = [];
  for (const f of trees[1].folders) for (const e of f.entries) {
    if (e.entries) continue;
    e.start = e.size ? next : 0;
    if (e.size) files.push({ at: next * SECTOR, size: e.size, path: e.path });
    next += sectorsOf(e.size);
  }
  if (next > 0xffffffff) throw fail(`„${name}“ ist zu groß für eine CD.`);

  const header = Buffer.alloc(head);
  const labels = [[...plain(name)].slice(0, 32).join(''), name.slice(0, 16)];
  trees.forEach((t, i) => {
    descriptor(i + 1, t, labels[i], tables[i], next, root.time).copy(header, (16 + i) * SECTOR);
    t.pathTable(false).copy(header, tables[i][0] * SECTOR);
    t.pathTable(true).copy(header, tables[i][1] * SECTOR);
    t.write(header);
  });
  header.set([255, ...Buffer.from('CD001'), 1], 18 * SECTOR);

  let open = null; // the file read last
  async function readFile(file, block, from) {
    if (open?.file !== file) {
      await open?.handle.close();
      open = null;
      open = { file, handle: await fs.open(file.path, 'r') };
    }
    for (let done = 0; done < block.length;) {
      const { bytesRead } = await open.handle.read(block, done, block.length - done, from + done);
      if (!bytesRead) throw new Error('file became shorter');
      done += bytesRead;
    }
  }
  /** Index of the last file that starts at or before a position. */
  function fileAt(at) {
    let [low, high] = [0, files.length];
    while (low < high) { const mid = (low + high) >> 1; if (files[mid].at <= at) low = mid + 1; else high = mid; }
    return low - 1;
  }

  return {
    name,
    size: next * SECTOR,
    async read(block, at) {
      block.fill(0);
      const end = at + block.length;
      if (at < head) header.copy(block, 0, at);
      for (let i = Math.max(0, fileAt(at)); i < files.length && files[i].at < end; i++) {
        const f = files[i];
        const [from, to] = [Math.max(at, f.at), Math.min(end, f.at + f.size)];
        if (from < to) await readFile(f, block.subarray(from - at, to - at), from - f.at);
      }
    },
    async close() { await open?.handle.close(); open = null; },
  };
}
