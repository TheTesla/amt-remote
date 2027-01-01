/**
 * Answers ATAPI commands for the two virtual drives. Pure logic: returns what to send, no I/O.
 * Mode pages follow MeshCommander (Apache-2.0, Ylian Saint-Hilaire), whose values real firmware accepts.
 */
export const CD = 0xb0;
export const FLOPPY = 0xa0;
export const SECTOR = { [CD]: 2048, [FLOPPY]: 512 };

const good = { kind: 'good' };
const error = (sense, asc, asq = 0) => ({ kind: 'error', sense, asc, asq });
export const MEDIUM_ERROR = error(0x03, 0x11);
const NO_MEDIUM = error(0x02, 0x3a);
const BAD_COMMAND = error(0x05, 0x20);
const OUT_OF_RANGE = error(0x05, 0x21);
const BAD_FIELD = error(0x05, 0x24);
const WRITE_PROTECTED = error(0x07, 0x27);

const zeros = (n) => Array(n).fill(0);
const be32 = (n) => [n >>> 24, n >> 16 & 255, n >> 8 & 255, n & 255];
const data = (bytes, limit = Infinity) => (limit === 0 ? good : { kind: 'data', data: Buffer.from(bytes).subarray(0, limit) });

const CD_PAGES = {
  0x01: [0x01, 0x06, 0x00, 0xff, 0, 0, 0, 0],
  0x1a: [0x1a, 0x0a, ...zeros(10)],
  0x1d: [0x1d, 0x0a, ...zeros(10)],
  0x2a: [0x2a, 0x18, 0, 0, 0, 0, 0x20, 0, 0, 0, 0, 0, 0, 0x80, ...zeros(12)],
};
const floppyPages = (geometry) => ({
  0x01: [0x01, 0x0a, 0x00, 0x01, 0, 0, 0, 0, 0x02, 0, 0, 0],
  0x03: [0x03, 0x16, 0x00, 0xa0, 0, 0, 0, 0, 0x00, 0x12, 0x02, 0x00, ...zeros(6), 0xa0, 0, 0, 0],
  0x05: [0x05, 0x1e, ...geometry, ...zeros(10), 0x28, ...zeros(7), 0x02, 0xd0, 0, 0],
  0x08: [0x08, 0x0a, ...zeros(10)],
  0x0b: [0x0b, 0x06, 0, 0, 0, 0x11, 0x24, 0x31],
});
const FLOPPY_1440 = { type: 0x24, pages: floppyPages([0x04, 0xb0, 0x02, 0x12, 0x02, 0x00, 0x00, 0x50]) };
const LS120 = { type: 0x31, pages: floppyPages([0x10, 0xa9, 0x08, 0x20, 0x02, 0x00, 0x03, 0xc3]) };
const CDROM = { type: 0x01, pages: CD_PAGES };

// Feature descriptors for GET CONFIGURATION: number, flags (persistent/current), payload.
const FEATURES = [
  [0x000, 0x03, [0x00, 0x08, 0x01, 0x00]], // profile list: CD-ROM, current
  [0x001, 0x03, [0, 0, 0, 0x02]], // core, ATAPI
  [0x002, 0x03, [0, 0, 0, 0]], // morphing
  [0x003, 0x03, [0x29, 0, 0, 0x02]], // removable medium, tray
  [0x010, 0x01, [0, 0, 0x08, 0, 0, 0x01, 0, 0]], // random readable, 2048 bytes
  [0x01e, 0x03, []], // CD read
  [0x100, 0x03, []], // power management
  [0x105, 0x03, []], // timeout
];

const msf = (lba) => { const f = lba + 150; return [0, Math.min(255, Math.floor(f / 4500)), Math.floor(f / 75) % 60, f % 75]; };

const DISC = [0, 0x20, 0x0e, 1, 1, 1, 1, ...zeros(27)]; // finished disc with one session and one track

/**
 * sectors is the medium size in sectors, 0 when the drive is empty. usb: the PC sees the drives over USB (from AMT 11).
 * An error in place of requested data then makes it reset the drive over and over, so such requests get an answer
 * (finding of OpenLAMT, Apache-2.0).
 */
export function atapi(device, cdb, sectors, usb = false) {
  const isCd = device === CD;
  const limit = cdb.readUInt16BE(7);
  const read = (lba, count) => (lba + count > sectors ? OUT_OF_RANGE : count ? { kind: 'read', lba, count } : good);

  switch (cdb[0]) {
    case 0x1b: return good; // start/stop
    case 0x4a: { // event status: medium present or not, nothing changed
      if (!(cdb[1] & 1)) return usb ? good : BAD_FIELD;
      if (!(cdb[4] & 0x10)) return data([0, 2, 0x80, 0x10], limit);
      return data([0, 6, 0x04, 0x10, 0, sectors ? 2 : 0, 0, 0], limit);
    }
  }
  if (!sectors) {
    if (!usb) return NO_MEDIUM;
    switch (cdb[0]) {
      case 0x00: case 0x08: case 0x28: case 0xa8: case 0x1a: case 0x43: case 0x51: case 0x52: return good;
      case 0x25: return data([0, 0, 0, 0, ...be32(SECTOR[device])]);
      case 0x23: return data([0, 0, 0, 8, 0, 0, 0, 0, 0x03, ...be32(SECTOR[device]).slice(1)], limit);
    }
  }

  switch (cdb[0]) {
    case 0x00: return good; // test unit ready
    case 0x1e: return good; // allow medium removal
    case 0x08: return read(cdb.readUIntBE(1, 3) & 0x1fffff, cdb[4] || 256);
    case 0x28: return read(cdb.readUInt32BE(2), limit);
    case 0xa8: return read(cdb.readUInt32BE(2), cdb.readUInt32BE(6));
    case 0x0a: case 0x2a: case 0x2e: case 0xaa: return WRITE_PROTECTED;
    case 0x25: return data([...be32(sectors - 1), ...be32(SECTOR[device])]);
    case 0x1a: // mode sense (6)
      return cdb[2] === 0x3f && cdb[3] === 0 ? data([0, isCd ? 0x05 : 0x00, 0x80, 0], cdb[4]) : usb ? good : BAD_FIELD;
    case 0x5a: { // mode sense (10)
      const { type, pages } = isCd ? CDROM : sectors <= 2880 ? FLOPPY_1440 : LS120;
      const page = cdb[2] & 0x3f;
      const body = page === 0x3f ? (isCd ? [0x01, 0x2a] : [0x01, 0x03, 0x05, 0x08, 0x0b]).flatMap((p) => pages[p]) : pages[page];
      if (!body) return BAD_FIELD;
      return data([0, body.length + 6, type, 0x80, 0, 0, 0, 0, ...body], limit);
    }
    case 0x23: // format capacities
      return data([0, 0, 0, 8, ...be32(sectors), 0x02, ...be32(SECTOR[device]).slice(1)], limit);
    case 0x43: { // table of contents: one data track
      if (!isCd) return usb ? good : BAD_COMMAND;
      const format = cdb[2] & 0x0f || cdb[9] >> 6;
      const address = cdb[1] & 2 ? msf : be32;
      if (format === 0) return data([0, 18, 1, 1, 0, 0x14, 1, 0, ...address(0), 0, 0x14, 0xaa, 0, ...address(sectors)], limit);
      if (format === 1) return data([0, 10, 1, 1, 0, 0x14, 1, 0, ...address(0)], limit);
      return BAD_FIELD;
    }
    case 0x46: { // get configuration
      if (!isCd) return usb ? good : BAD_COMMAND;
      const first = cdb.readUInt16BE(2);
      const only = (cdb[1] & 3) === 2;
      const list = FEATURES.filter(([n]) => (only ? n === first : n >= first))
        .flatMap(([n, flags, payload]) => [n >> 8, n & 255, flags, payload.length, ...payload]);
      return data([...be32(list.length + 4), 0, 0, 0, 0x08, ...list], limit);
    }
    case 0x51: return usb && isCd ? data(DISC, limit) : BAD_COMMAND;
    case 0x52: // the only track: number, session, data, size, last address
      return usb && isCd ? data([0, 0x22, 1, 1, 0, 0x04, 0x01, ...zeros(17), ...be32(sectors), ...be32(sectors - 1), ...zeros(4)], limit) : BAD_COMMAND;
    case 0xac: return data([0, 0, 0, 4, 0x02, 0, 0, 0]); // performance
    default: return BAD_COMMAND;
  }
}
