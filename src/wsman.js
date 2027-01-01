import http from 'node:http';
import { parseXml, toObject, escapeXml, find } from './xml.js';
import { parseChallenge, digestHeader } from './digest.js';
import { openSocket } from './transport.js';
import { AmtError } from './errors.js';

const NAMESPACES = {
  AMT: 'http://intel.com/wbem/wscim/1/amt-schema/1/',
  IPS: 'http://intel.com/wbem/wscim/1/ips-schema/1/',
  CIM: 'http://schemas.dmtf.org/wbem/wscim/1/cim-schema/2/',
};
const TRANSFER = 'http://schemas.xmlsoap.org/ws/2004/09/transfer/';
const ENUMERATION = 'http://schemas.xmlsoap.org/ws/2004/09/enumeration';
const ADDRESSING = 'http://schemas.xmlsoap.org/ws/2004/08/addressing';
const WSMAN = 'http://schemas.dmtf.org/wbem/wsman/1/wsman.xsd';

const RETURN_CODES = {
  1: 'interner Fehler oder nicht unterstützt', 2: 'Gerät noch nicht bereit', 16: 'nicht erlaubt', 36: 'ungültiger Parameter',
  1024: 'durch Richtlinie gesperrt', 2050: 'diese Startoption wird nicht unterstützt', 2066: 'nicht unterstützt oder ungültig',
};

export const resourceUri = (cls) => NAMESPACES[cls.slice(0, 3)] + cls;

/** Endpoint reference as raw XML, for method arguments that point at another object. */
export const reference = (cls, selectors) => ({
  xml: `<Address xmlns="${ADDRESSING}">${ADDRESSING}</Address><ReferenceParameters xmlns="${ADDRESSING}"><ResourceURI xmlns="${WSMAN}">${resourceUri(cls)}</ResourceURI><SelectorSet xmlns="${WSMAN}">${
    Object.entries(selectors).map(([k, v]) => `<Selector Name="${escapeXml(k)}">${escapeXml(v)}</Selector>`).join('')}</SelectorSet></ReferenceParameters>`,
});

const fields = (obj) => Object.entries(obj).flatMap(([k, v]) => [v].flat().filter((x) => x !== null && x !== undefined).map((x) => {
  if (typeof x === 'object' && x.xml === undefined) throw new Error(`Feld ${k} lässt sich nicht senden`);
  return `<r:${k}>${x.xml ?? escapeXml(x)}</r:${k}>`;
})).join('');

/** WS-Management client for one device. Calls run strictly one after another; AMT has few connection slots. */
export class WsmanClient {
  #opts; #agent; #challenge = null; #nc = 0; #queue = Promise.resolve(); #id = 0;

  constructor({ host, port, tls = false, user, password, checkCertificate, timeout = 20000 }) {
    this.#opts = { host, port: port ?? (tls ? 16993 : 16992), tls, user, password, checkCertificate, timeout };
    this.#agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    this.#agent.createConnection = (_o, cb) => { openSocket({ ...this.#opts, timeout: Math.min(timeout, 10000) }).then((s) => cb(null, s), cb); };
  }

  close() { this.#agent.destroy(); }

  async get(cls) {
    return toObject((await this.#call(cls, `${TRANSFER}Get`, '', true)).children[0]);
  }

  async put(cls, obj) {
    await this.#call(cls, `${TRANSFER}Put`, `<r:${cls} xmlns:r="${resourceUri(cls)}">${fields(obj)}</r:${cls}>`);
  }

  async enumerate(cls) {
    const start = toObject(await this.#call(cls, `${ENUMERATION}/Enumerate`, `<Enumerate xmlns="${ENUMERATION}"/>`, true));
    let context = start.EnumerateResponse.EnumerationContext;
    const items = [];
    for (let i = 0; context && i < 1000; i++) {
      const body = await this.#call(cls, `${ENUMERATION}/Pull`, `<Pull xmlns="${ENUMERATION}"><EnumerationContext>${escapeXml(context)}</EnumerationContext><MaxElements>999</MaxElements><MaxCharacters>99999</MaxCharacters></Pull>`);
      const response = body.children[0];
      for (const item of find(response, 'Items')?.children ?? []) items.push({ $class: item.name, ...toObject(item) });
      if (find(response, 'EndOfSequence')) break;
      context = find(response, 'EnumerationContext')?.text;
    }
    return items;
  }

  async invoke(cls, method, args = {}) {
    const uri = resourceUri(cls);
    const body = await this.#call(cls, `${uri}/${method}`, `<r:${method}_INPUT xmlns:r="${uri}">${fields(args)}</r:${method}_INPUT>`);
    const out = toObject(body.children[0]);
    const rv = Number(out.ReturnValue ?? 0);
    if (rv === 2081) throw new AmtError('CONSENT_REQUIRED', 'Der PC verlangt zuerst einen Zustimmungscode.');
    if (rv !== 0) throw new AmtError('RETURN_VALUE', `${method}: ${RETURN_CODES[rv] ?? 'abgelehnt'} (Code ${rv})`, { returnValue: rv });
    return out;
  }

  #call(cls, action, body, repeatable = false) {
    const xml = `<?xml version="1.0" encoding="utf-8"?><Envelope xmlns="http://www.w3.org/2003/05/soap-envelope" xmlns:a="${ADDRESSING}" xmlns:w="${WSMAN}"><Header><a:Action>${action}</a:Action><a:To>/wsman</a:To><w:ResourceURI>${resourceUri(cls)}</w:ResourceURI><a:MessageID>${++this.#id}</a:MessageID><a:ReplyTo><a:Address>${ADDRESSING}/role/anonymous</a:Address></a:ReplyTo><w:OperationTimeout>PT60S</w:OperationTimeout></Header><Body>${body}</Body></Envelope>`;
    const job = this.#queue.then(() => this.#exchange(cls, xml, repeatable));
    this.#queue = job.catch(() => {});
    return job;
  }

  async #exchange(cls, xml, repeatable) {
    let sentLogin = false;
    for (let round = 0; round < 3; round++) {
      let login;
      if (this.#challenge) {
        login = digestHeader({ ...this.#opts, method: 'POST', uri: '/wsman', challenge: this.#challenge, nc: ++this.#nc });
      }
      const usedNonce = this.#challenge?.nonce;
      const res = await this.#post(xml, login, repeatable);
      if (res.status === 401) {
        // A login with a fresh nonce that fails means wrong credentials. Never repeat it: AMT delays or locks.
        if (login && sentLogin) { this.#challenge = null; throw new AmtError('AUTH', 'Benutzername oder Passwort ist falsch.'); }
        this.#challenge = parseChallenge(res.headers['www-authenticate']);
        this.#nc = 0;
        if (!this.#challenge) throw new AmtError('AUTH', 'Das Gerät bietet keine unterstützte Anmeldung an.');
        sentLogin = this.#challenge.nonce !== usedNonce;
        continue;
      }
      let envelope;
      try { envelope = parseXml(res.body.trim()); } catch { envelope = null; }
      const payload = envelope && find(envelope, 'Body');
      if (res.status !== 200 || !payload || payload.children[0]?.name === 'Fault') {
        const reason = payload?.children[0] && find(find(payload.children[0], 'Reason'), 'Text')?.text;
        throw new AmtError('FAULT', `Gerät meldet Fehler bei ${cls}: ${reason || `HTTP ${res.status}`}`, { status: res.status });
      }
      return payload;
    }
    throw new AmtError('AUTH', 'Anmeldung am Gerät nicht möglich.');
  }

  async #post(xml, authorization, repeatable) {
    try {
      return await this.#send(xml, authorization);
    } catch (e) {
      // The device may close an idle connection just as it is reused. Only reads are safe to repeat.
      if (e.reused && repeatable) return this.#send(xml, authorization);
      throw e;
    }
  }

  #send(xml, authorization) {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(xml);
      const headers = { 'Content-Type': 'application/soap+xml;charset=UTF-8', 'Content-Length': data.length };
      if (authorization) headers.Authorization = authorization;
      const { host, port, timeout } = this.#opts;
      const req = http.request({ host, port, method: 'POST', path: '/wsman', agent: this.#agent, headers, insecureHTTPParser: true }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }); });
        res.on('error', fail);
      });
      const fail = (e) => {
        clearTimeout(timer);
        if (e instanceof AmtError) return reject(e);
        reject(new AmtError('CONNECTION', `Verbindung zum Gerät abgebrochen (${e.code ?? e.message}).`, { reused: req.reusedSocket }));
      };
      const timer = setTimeout(() => req.destroy(new AmtError('TIMEOUT', 'Das Gerät antwortet nicht.')), timeout);
      req.on('error', fail);
      req.end(data);
    });
  }
}
