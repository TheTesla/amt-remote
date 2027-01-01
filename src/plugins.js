import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { AmtError } from './errors.js';

const MAX_DOWNLOAD = 64 * 2 ** 20;
const fail = (message) => { throw new AmtError('PLUGIN', message); };
const newestFirst = (a, b) => b.localeCompare(a, 'en', { numeric: true });

/** Start images that can be installed. Each knows where to find its newest version. */
const PLUGINS = {
  memtest86plus: {
    name: 'Memtest86+',
    description: 'Prüft den Arbeitsspeicher. Lädt das aktuelle Image von memtest.org.',
    source: 'https://memtest.org/',
    async download(source) {
      const page = (await get(source)).toString('latin1');
      const [version] = [...page.matchAll(/\/download\/v(\d[\d.]*)\/mt86plus_\1_x86_64\.iso\.zip/g)].map((m) => m[1]).sort(newestFirst);
      if (!version) fail('Auf memtest.org ist kein Image zu finden.');
      const folder = new URL(`/download/v${version}/`, source);
      const file = `mt86plus_${version}_x86_64.iso.zip`;
      const sums = (await get(new URL('sha256sum.txt', folder))).toString('latin1');
      const wanted = sums.split('\n').map((l) => l.trim().split(/\s+/)).find(([, name]) => name?.split('/').at(-1) === file)?.[0];
      const packed = await get(new URL(file, folder));
      if (crypto.createHash('sha256').update(packed).digest('hex') !== wanted) fail('Die Prüfsumme des Downloads stimmt nicht. Es wurde nichts installiert.');
      return { version, image: unzip(packed) };
    },
  },
};

async function get(url) {
  let r;
  try {
    r = await fetch(url, { signal: AbortSignal.timeout(120000) });
    if (r.ok && Number(r.headers.get('content-length')) <= MAX_DOWNLOAD) return Buffer.from(await r.arrayBuffer());
  } catch (e) { fail(`${new URL(url).host} ist nicht erreichbar: ${e.cause?.message ?? e.message}`); }
  return fail(`${url} lässt sich nicht laden (Status ${r.status}).`);
}

/** The first file of an archive. */
function unzip(b) {
  const end = b.lastIndexOf('PK\x05\x06');
  const entry = end < 0 ? -1 : b.readUInt32LE(end + 16);
  if (entry < 0 || b.toString('latin1', entry, entry + 4) !== 'PK\x01\x02') fail('Das Archiv ist beschädigt.');
  const method = b.readUInt16LE(entry + 10); const size = b.readUInt32LE(entry + 20); const local = b.readUInt32LE(entry + 42);
  const start = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
  const data = b.subarray(start, start + size);
  return method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: 4 * MAX_DOWNLOAD });
}

export class Plugins {
  #dir; #source;
  constructor(dir, source) { this.#dir = dir; this.#source = source; }

  async #versions(id) {
    const names = await fs.readdir(this.#dir).catch(() => []);
    return names.map((n) => (n.startsWith(`${id}-`) && /^(\d[\d.]*)\.iso$/.exec(n.slice(id.length + 1)))?.[1]).filter(Boolean).sort(newestFirst);
  }
  #file(id, version) { return path.join(this.#dir, `${id}-${version}.iso`); }
  #known(id) { return Object.hasOwn(PLUGINS, id) ? PLUGINS[id] : (() => { throw new AmtError('ROUTE', 'Unbekanntes Plugin.'); })(); }

  async state(id) {
    const { name, description } = this.#known(id);
    const [version] = await this.#versions(id);
    const image = version && this.#file(id, version);
    return { id, name, description, installed: version ? { version, image, size: (await fs.stat(image)).size } : null };
  }
  list() { return Promise.all(Object.keys(PLUGINS).map((id) => this.state(id))); }

  /** Installs the newest version, replacing an older one only once the download is checked. */
  async install(id) {
    const plugin = this.#known(id);
    const { version, image } = await plugin.download(this.#source ?? plugin.source);
    await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const part = `${this.#file(id, version)}.${crypto.randomUUID()}`;
    await fs.writeFile(part, image);
    await fs.rename(part, this.#file(id, version));
    await this.#remove(id, version);
    return this.state(id);
  }
  async uninstall(id) { this.#known(id); await this.#remove(id); return this.state(id); }
  async #remove(id, except) {
    for (const v of await this.#versions(id)) if (v !== except) await fs.rm(this.#file(id, v), { force: true });
  }
}
