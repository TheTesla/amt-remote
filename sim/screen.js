const be16 = (n) => [n >> 8 & 255, n & 255];
const be32 = (n) => [n >>> 24, n >> 16 & 255, n >> 8 & 255, n & 255];

/** Plays the RFB server inside AMT: 64x64 tiles, RGB565, ZRLE sub-encodings in stored deflate blocks. */
export async function serveScreen(r, send, dev, { width = 800, height = 600, fps = 15 } = {}) {
  send(Buffer.from('RFB 004.000\n'));
  const version = (await r.read(12)).toString();
  if (version !== 'RFB 003.008\n') throw new Error('version');
  send([1, 1]);
  await r.read(1);
  send(be32(0));
  await r.read(1);
  const name = Buffer.from('Intel(r) AMT KVM');
  send([...be16(width), ...be16(height), 16, 16, 0, 1, ...be16(31), ...be16(63), ...be16(31), 11, 5, 0, 0, 0, 0, ...be32(name.length)], name);

  const mouse = { x: 0, y: 0, buttons: 0 };
  let bpp = 2; let frame = 0; let started = false; let size = { width, height };
  dev.resize = (w, h) => { size = { width: w, height: h }; };
  dev.breakPicture = () => send([9]); // a message that does not exist
  dev.messages = [];

  const colour = (r5, g6, b5) => (bpp === 2 ? [(g6 << 5 | b5) & 255, r5 << 3 | g6 >> 3] : [(r5 >> 2) << 5 | (g6 >> 3) << 2 | b5 >> 3]);
  function tile(x, y, w, h) {
    const near = mouse.x >= x && mouse.x < x + w && mouse.y >= y && mouse.y < y + h;
    let body;
    if (near) { // raw pixels with a crosshair at the pointer
      body = [0];
      for (let py = 0; py < h; py++) for (let px = 0; px < w; px++) {
        const hit = x + px === mouse.x || y + py === mouse.y;
        body.push(...(hit ? (mouse.buttons ? colour(31, 0, 0) : colour(31, 63, 31)) : colour(4, 12, 10)));
      }
    } else if (y === 0) { // plain RLE: a moving bar
      const split = Math.min(w * h - 1, 1 + frame * 97 % (w * h - 1));
      const run = (n) => { const o = []; for (n -= 1; n >= 255; n -= 255) o.push(255); return [...o, n]; };
      body = [128, ...colour(31, 40, 0), ...run(split), ...colour(0, 20, 20), ...run(w * h - split)];
    } else if ((x + y) / 64 % 2 < 1) body = [1, ...colour(3, 10, 8)];
    else { // two-colour palette, vertical stripes
      const row = Array.from({ length: Math.ceil(w / 8) }, () => 0x0f);
      body = [2, ...colour(3, 10, 8), ...colour(5, 14, 12), ...Array.from({ length: h }, () => row).flat()];
    }
    // The zlib header comes once, in front of the first tile.
    const header = started ? [] : [0x78, 0x9c];
    started = true;
    const block = [...header, 0, body.length & 255, body.length >> 8, ~body.length & 255, (~body.length >> 8) & 255, ...body];
    return [...be16(x), ...be16(y), ...be16(w), ...be16(h), ...be32(16), ...be32(block.length), ...block];
  }

  let busy = Promise.resolve();
  const update = async (incremental) => {
    if (incremental) await new Promise((res) => setTimeout(res, 1000 / fps));
    frame++;
    if (size.width !== width || size.height !== height) {
      ({ width, height } = size);
      return send([0, 0, ...be16(1), 0, 0, 0, 0, ...be16(width), ...be16(height), ...be32(0xffffff21)]);
    }
    const tiles = [];
    for (let y = 0; y < height; y += 64) for (let x = 0; x < width; x += 64) {
      const near = Math.abs(mouse.x - x - 32) < 160 && Math.abs(mouse.y - y - 32) < 160;
      if (!incremental || y === 0 || near) tiles.push(tile(x, y, Math.min(64, width - x), Math.min(64, height - y)));
    }
    send([0, 0, ...be16(tiles.length)]);
    for (const x of tiles) send(x);
  };

  for (;;) {
    const type = (await r.read(1))[0];
    if (type === 0) { const b = await r.read(19); bpp = b[3] / 8; dev.messages.push('format'); }
    else if (type === 2) { const n = (await r.read(3)).readUInt16BE(1); const e = await r.read(n * 4); dev.encodings = Array.from({ length: n }, (_, i) => e.readInt32BE(i * 4)); }
    else if (type === 3) { const b = await r.read(9); busy = busy.then(() => update(b[0] === 1)); }
    else if (type === 4) { const b = await r.read(7); dev.input.push(['key', b.readUInt32BE(3), b[0]]); }
    else if (type === 5) { const b = await r.read(5); Object.assign(mouse, { buttons: b[0], x: b.readUInt16BE(1), y: b.readUInt16BE(3) }); dev.input.push(['mouse', mouse.x, mouse.y, mouse.buttons]); }
    else throw new Error(`unexpected RFB message ${type}`);
  }
}
