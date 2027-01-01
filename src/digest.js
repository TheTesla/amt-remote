import crypto from 'node:crypto';

export const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');
const quote = (s) => `"${String(s).replace(/["\\]/g, '\\$&')}"`;

/** Parses a WWW-Authenticate header. Returns null unless it is a usable digest challenge. */
export function parseChallenge(header) {
  if (!header || !/^digest\s/i.test(header)) return null;
  const out = {};
  for (const m of header.slice(7).matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|([^\s,]+))/g)) {
    out[m[1].toLowerCase()] = m[2] ?? m[3];
  }
  if (!out.realm || !out.nonce) return null;
  if (out.qop) out.qop = out.qop.split(',').map((q) => q.trim()).find((q) => q === 'auth');
  return out;
}

/** Builds the Authorization header (MD5, which is all AMT 9 offers). */
export function digestHeader({ user, password, method, uri, challenge, nc, cnonce = crypto.randomBytes(16).toString('hex') }) {
  const { realm, nonce, qop, opaque } = challenge;
  const count = nc.toString(16).padStart(8, '0');
  const ha1 = md5(`${user}:${realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = qop ? md5(`${ha1}:${nonce}:${count}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);
  let h = `Digest username=${quote(user)}, realm=${quote(realm)}, nonce=${quote(nonce)}, uri=${quote(uri)}, response="${response}"`;
  if (qop) h += `, qop=${qop}, nc=${count}, cnonce="${cnonce}"`;
  if (opaque !== undefined) h += `, opaque=${quote(opaque)}`;
  return h;
}
