import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AmtError } from './errors.js';

/** The list of PCs, kept in a file. Passwords are never written. */
export class HostStore {
  #file; #hosts; #writing = Promise.resolve();
  constructor(file, hosts) { this.#file = file; this.#hosts = hosts; }

  static async open(file) {
    try {
      return new HostStore(file, JSON.parse(await fs.readFile(file, 'utf8')));
    } catch (e) {
      if (e.code === 'ENOENT') return new HostStore(file, []);
      throw new Error(`PC-Liste ${file} ist nicht lesbar: ${e.message}`);
    }
  }

  list() { return this.#hosts.map(({ id, name, address, user, tls }) => ({ id, name, address, user, tls })); }
  get(id) { return this.#hosts.find((h) => h.id === id); }

  async add({ name, address, user = 'admin', tls = false }) {
    const ok = (s, re) => typeof s === 'string' && re.test(s);
    if (!ok(address, /^[A-Za-z0-9.:_-]{1,253}$/)) throw new AmtError('INPUT', 'Bitte eine IP-Adresse oder einen Rechnernamen angeben.');
    if (!ok(user, /^[\x21-\x7e]{1,32}$/)) throw new AmtError('INPUT', 'Der Benutzername ist ungültig.');
    const host = { id: crypto.randomUUID(), name: String(name || address).trim().slice(0, 80), address, user, tls: tls === true, fingerprint: null };
    this.#hosts.push(host);
    await this.#save();
    return host;
  }

  async trust(id, fingerprint) { this.get(id).fingerprint = fingerprint; await this.#save(); }
  async remove(id) { this.#hosts = this.#hosts.filter((h) => h.id !== id); await this.#save(); }

  #save() {
    const job = this.#writing.then(async () => {
      await fs.mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      const tmp = `${this.#file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(this.#hosts, null, 2)}\n`, { mode: 0o600 });
      await fs.rename(tmp, this.#file);
    });
    this.#writing = job.catch(() => {});
    return job;
  }
}
