// Stands in for memtest.org: start page, checksums and zipped images.
import crypto from 'node:crypto';
import http from 'node:http';
import zlib from 'node:zlib';
import { once } from 'node:events';

function zip(name, content) {
  const packed = zlib.deflateRawSync(content);
  const file = Buffer.from(name);
  const fields = Buffer.alloc(26); // from "version needed" to "extra length"
  fields.writeUInt16LE(20, 0); fields.writeUInt16LE(8, 4); fields.writeUInt32LE(zlib.crc32(content), 10);
  fields.writeUInt32LE(packed.length, 14); fields.writeUInt32LE(content.length, 18); fields.writeUInt16LE(file.length, 22);
  const local = Buffer.concat([Buffer.from('PK\x03\x04'), fields, file, packed]);
  const entry = Buffer.concat([Buffer.from('PK\x01\x02\x14\0'), fields, Buffer.alloc(14), file]);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06'); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(entry.length, 12); end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, entry, end]);
}

/** versions: { '9.20': Buffer }. Set `damaged` to deliver files that do not match their checksum. */
export async function startMemtestSite(versions) {
  const site = { versions, damaged: false };
  const server = http.createServer((req, res) => {
    const send = (body) => res.end(body);
    if (req.url === '/') return send(Object.keys(site.versions).map((v) => `<a href="/download/v${v}/mt86plus_${v}_x86_64.iso.zip">ISO</a> <a href="/download/v${v}/mt86plus_${v}_x86_64.grub.iso.zip">GRUB</a>`).join('\n'));
    const [, v, file] = /^\/download\/v([\d.]+)\/(.+)$/.exec(req.url) ?? [];
    const packed = site.versions[v] && zip('memtest.iso', site.versions[v]);
    if (packed && file === `mt86plus_${v}_x86_64.iso.zip`) return send(site.damaged ? Buffer.concat([packed, Buffer.from('x')]) : packed);
    if (packed && file === 'sha256sum.txt') return send(`${'0'.repeat(64)}  v${v}/mt86plus_${v}_x86_64.grub.iso.zip\n${crypto.createHash('sha256').update(packed).digest('hex')}  v${v}/mt86plus_${v}_x86_64.iso.zip\n`);
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return Object.assign(site, { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) });
}
