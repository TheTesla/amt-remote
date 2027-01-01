import net from 'node:net';
import tls from 'node:tls';
import { constants } from 'node:crypto';
import { AmtError } from './errors.js';

// AMT 9 only speaks TLS 1.0/1.1 (later updates 1.2) with RSA and SHA1. Modern defaults refuse that, so
// it is allowed here, for AMT connections only. Protection comes from pinning the certificate.
const LEGACY_TLS = {
  minVersion: 'TLSv1',
  maxVersion: 'TLSv1.2',
  ciphers: 'RSA+AES:ECDHE+AES:!aNULL:!MD5:!DSS:@SECLEVEL=0',
  secureOptions: constants.SSL_OP_LEGACY_SERVER_CONNECT | constants.SSL_OP_NO_COMPRESSION,
  rejectUnauthorized: false,
};

/**
 * Opens a TCP or TLS connection to the device. With TLS, checkCertificate(fingerprint) runs before
 * anything is sent and must throw when the certificate is not trusted.
 */
export async function openSocket(options) {
  try {
    return await attempt(options, 'TLSv1.2');
  } catch (e) {
    // Some firmware drops the connection instead of negotiating down.
    if (!options.tls || !e.handshake) throw describe(e, options);
    try {
      return await attempt(options, 'TLSv1');
    } catch (e2) {
      throw describe(e2, options);
    }
  }
}

function attempt({ host, port, tls: useTls, checkCertificate, timeout = 10000 }, maxVersion) {
  return new Promise((resolve, reject) => {
    const raw = net.connect({ host, port });
    let socket = raw;
    const fail = (e) => {
      clearTimeout(timer);
      socket.on('error', () => {});
      // Only destroy the outermost socket, and not from inside its own callback: pulling the TCP
      // socket away from under a live TLS socket crashes the whole Node process.
      setImmediate(() => socket.destroy());
      reject(e);
    };
    const timer = setTimeout(() => fail(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeout);
    const done = () => { clearTimeout(timer); socket.off('error', fail); socket.setNoDelay(true); resolve(socket); };
    raw.once('error', fail);
    raw.once('connect', () => {
      if (!useTls) return done();
      raw.off('error', fail);
      const handshakeFail = (e) => fail(Object.assign(e, { handshake: true }));
      const closed = () => handshakeFail(new Error('Verbindung beim TLS-Aufbau geschlossen'));
      socket = tls.connect({ ...LEGACY_TLS, maxVersion, socket: raw });
      socket.once('error', handshakeFail);
      socket.once('close', closed);
      socket.once('secureConnect', () => {
        socket.off('error', handshakeFail);
        socket.off('close', closed);
        try {
          checkCertificate(socket.getPeerCertificate().fingerprint256);
        } catch (e) { return fail(e); }
        done();
      });
    });
  });
}

function describe(e, { host, port }) {
  if (e instanceof AmtError) return e;
  const where = `${host}:${port}`;
  switch (e.code) {
    case 'ECONNREFUSED': return new AmtError('REFUSED', `${where} lehnt die Verbindung ab. Ist AMT aktiviert und stimmt die TLS-Einstellung?`);
    case 'ETIMEDOUT': return new AmtError('TIMEOUT', `${where} antwortet nicht.`);
    case 'EHOSTUNREACH': case 'ENETUNREACH': return new AmtError('UNREACHABLE', `${where} ist im Netz nicht erreichbar.`);
    case 'ENOTFOUND': case 'EAI_AGAIN': return new AmtError('NOT_FOUND', `Der Name „${host}“ lässt sich nicht auflösen.`);
    default: return e.handshake ? new AmtError('TLS', `TLS-Verbindung zu ${where} fehlgeschlagen: ${e.message}`) : e;
  }
}
