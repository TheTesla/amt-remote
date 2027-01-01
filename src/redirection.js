import crypto from 'node:crypto';
import { openSocket } from './transport.js';
import { md5 } from './digest.js';
import { AmtError } from './errors.js';

const TYPES = {
  SOL: { label: 'Serielle Konsole', hello: [0x10, 0, 0, 0, 0x53, 0x4f, 0x4c, 0x20] },
  KVM: { label: 'Bildschirm (KVM)', hello: [0x10, 1, 0, 0, 0x4b, 0x56, 0x4d, 0x52] },
  IDER: { label: 'Laufwerke (IDE-R)', hello: [0x10, 0, 0, 0, 0x49, 0x44, 0x45, 0x52] },
};
const URI = '/RedirectionService';
const DIGEST = 4;

const lengthPrefixed = (...parts) => Buffer.concat(parts.flatMap((p) => {
  const b = Buffer.from(p, 'latin1');
  return [Buffer.from([b.length]), b];
}));

function authMessage(type, body) {
  const head = Buffer.from([0x13, 0, 0, 0, type, 0, 0, 0, 0]);
  head.writeUInt32LE(body.length, 5);
  return Buffer.concat([head, body]);
}

/**
 * Opens one redirection channel and logs in. Resolves with the paused socket and any bytes the
 * device sent after the login; from there on the stream belongs to the channel's own protocol.
 */
export async function openRedirection(target, type) {
  const { user, password, tls = false, timeout = 15000 } = target;
  const { label, hello } = TYPES[type];
  const socket = await openSocket({ ...target, timeout: Math.min(timeout, 10000), port: target.port ?? (tls ? 16995 : 16994) });

  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let loginSent = false;
    const cleanup = () => { clearTimeout(timer); socket.off('data', onData); socket.off('close', onClose); socket.off('error', onError); };
    const fail = (code, message) => { cleanup(); socket.on('error', () => {}); socket.destroy(); reject(new AmtError(code, message)); };
    const succeed = (used) => { cleanup(); socket.pause(); resolve({ socket, rest: buf.subarray(used) }); };
    const onClose = () => fail('CONNECTION', `${label}: Das Gerät hat die Verbindung geschlossen.`);
    const onError = (e) => fail('CONNECTION', `${label}: Verbindung abgebrochen (${e.code ?? e.message}).`);
    const timer = setTimeout(() => fail('TIMEOUT', `${label}: Das Gerät antwortet nicht.`), timeout);

    /** Handles one message and returns its length, 0 when incomplete, -1 when finished. */
    const step = () => {
      switch (buf[0]) {
        case 0x11: { // reply to hello
          if (buf.length < 2) return 0;
          if (buf[1] === 2) return fail('CHANNEL_BUSY', `${label} wird gerade von einer anderen Sitzung benutzt.`), -1;
          if (buf[1] === 3 || buf[1] === 1) return fail('CHANNEL_DISABLED', `${label} ist auf dem PC ausgeschaltet oder wird nicht unterstützt.`), -1;
          if (buf[1] !== 0) return fail('CHANNEL', `${label}: Das Gerät lehnt ab (Status ${buf[1]}).`), -1;
          if (buf.length < 13 || buf.length < 13 + buf[12]) return 0;
          socket.write(authMessage(0, Buffer.alloc(0)));
          return 13 + buf[12];
        }
        case 0x14: { // login reply
          if (buf.length < 9) return 0;
          const length = 9 + buf.readUInt32LE(5);
          if (length > 4096) return fail('PROTOCOL', `${label}: Unerwartete Antwort bei der Anmeldung.`), -1;
          if (buf.length < length) return 0;
          return onLogin(buf[1], buf[4], buf.subarray(9, length)) ?? length;
        }
        case 0x41: // screen channel is open
          if (buf.length < 8) return 0;
          return succeed(8), -1;
        default:
          return fail('PROTOCOL', `${label}: Unerwartete Antwort (0x${buf[0].toString(16)}).`), -1;
      }
    };

    const onLogin = (status, method, data) => {
      if (method === 0) {
        if (!data.includes(DIGEST)) return fail('AUTH', `${label}: Keine unterstützte Anmeldung.`), -1;
        socket.write(authMessage(DIGEST, lengthPrefixed(user, '', '', URI, '', '', '', '')));
        return;
      }
      if (status === 0) {
        if (type !== 'KVM') return succeed(9 + data.length), -1;
        socket.write(Buffer.from([0x40, 0, 0, 0, 0, 0, 0, 0]));
        return;
      }
      if (status !== 1 || method !== DIGEST || loginSent) return fail('AUTH', `${label}: Benutzername oder Passwort ist falsch.`), -1;
      const f = [];
      for (let p = 0; p < data.length && f.length < 3; p += data[p] + 1) f.push(data.toString('latin1', p + 1, p + 1 + data[p]));
      const [realm, nonce, qop] = f;
      if (!qop) return fail('PROTOCOL', `${label}: Anmeldung unvollständig.`), -1;
      const cnonce = crypto.randomBytes(16).toString('hex');
      const count = '00000002';
      const digest = md5(`${md5(`${user}:${realm}:${password}`)}:${nonce}:${count}:${cnonce}:${qop}:${md5(`POST:${URI}`)}`);
      socket.write(authMessage(DIGEST, lengthPrefixed(user, realm, nonce, URI, cnonce, count, digest, qop)));
      loginSent = true;
    };

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length) {
        const used = step();
        if (used <= 0) return;
        buf = buf.subarray(used);
      }
    };
    socket.on('data', onData);
    socket.on('close', onClose);
    socket.on('error', onError);
    socket.write(Buffer.from(hello));
  });
}
