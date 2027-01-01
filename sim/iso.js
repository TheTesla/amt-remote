/** Reads a CD image like an operating system: returns { path: content } with folders as null. joliet selects the long names. */
export function readIso(b, { joliet = true } = {}) {
  let root = null; let label;
  const text = (d) => (joliet ? Buffer.from(d).swap16().toString('utf16le') : d.toString('latin1'));
  for (let at = 16 * 2048; ; at += 2048) {
    if (b.toString('latin1', at + 1, at + 6) !== 'CD001') throw new Error('no volume descriptor');
    if (b[at] === 255) break;
    if (b[at] === (joliet ? 2 : 1)) {
      root = b.subarray(at + 156, at + 190);
      label = text(b.subarray(at + 40, at + 72)).trimEnd();
      if (b.readUInt32LE(at + 80) * 2048 !== b.length || b.readUInt32BE(at + 84) * 2048 !== b.length) throw new Error('wrong volume size');
    }
  }
  const found = {};
  const folder = (r, path, parent) => {
    const [start, size] = [r.readUInt32LE(2) * 2048, r.readUInt32LE(10)];
    if (start !== r.readUInt32BE(6) * 2048 || size !== r.readUInt32BE(14)) throw new Error('byte orders disagree');
    for (let at = start, n = 0; at < start + size; n++) {
      if (!b[at]) { at = (Math.floor(at / 2048) + 1) * 2048; n--; continue; }
      const e = b.subarray(at, at + b[at]);
      if (Math.floor(at / 2048) !== Math.floor((at + b[at] - 1) / 2048)) throw new Error('record crosses a sector');
      at += b[at];
      if (n < 2) { if (e[32] !== 1 || e[33] !== n || e.readUInt32LE(2) !== (n ? parent : r).readUInt32LE(2)) throw new Error('wrong . or ..'); continue; }
      const name = path + text(e.subarray(33, 33 + e[32]));
      if (e[25] & 2) { found[name] = null; folder(e, `${name}/`, r); } else {
        const from = e.readUInt32LE(2) * 2048;
        if (!name.endsWith(';1')) throw new Error(`no version: ${name}`);
        found[name.slice(0, -2)] = b.subarray(from, from + e.readUInt32LE(10));
      }
    }
  };
  folder(root, '', root);
  return { label, found };
}
