import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { parseXml, toObject, escapeXml, find } from '../src/xml.js';
import { defaultState } from './state.js';

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

/** Simulates the WS-Management side of an AMT 9.1 device. */
export async function startWsman({ port = 0, user = 'admin', password = 'P@ssw0rd', tls, delay = 0, state = defaultState() } = {}) {
  const realm = 'Digest:E0A00000000000000000000000000000';
  const nonces = new Set();
  const pulls = new Map();
  const dev = { state, challenges: 0, failedLogins: 0, maxParallel: 0, calls: [], nextReturnValue: 0, mute: false, consentCode: null, expireNonces: () => nonces.clear() };
  let active = 0;

  const handler = async (req, res) => {
    dev.maxParallel = Math.max(dev.maxParallel, ++active);
    res.on('close', () => { active--; });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (dev.mute) return;
    if (!authorized(req)) {
      const nonce = crypto.randomBytes(16).toString('base64');
      nonces.add(nonce);
      dev.challenges++;
      res.writeHead(401, { 'WWW-Authenticate': `Digest realm="${realm}", nonce="${nonce}",stale="false",qop="auth"`, Server: 'Intel(R) Active Management Technology 9.1.1' });
      return res.end('<html></html>');
    }
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const env = parseXml(Buffer.concat(chunks).toString());
    const header = toObject(find(env, 'Header'));
    const body = find(env, 'Body');
    const cls = header.ResourceURI.split('/').pop();
    const op = header.Action.split('/').pop();
    let out;
    try { out = run(cls, op, body, header.ResourceURI); } catch (e) { out = null; }
    res.writeHead(out === null ? 400 : 200, { 'Content-Type': 'application/soap+xml; charset=UTF-8', 'Transfer-Encoding': 'chunked' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?><a:Envelope xmlns:a="http://www.w3.org/2003/05/soap-envelope" xmlns:g="x" xmlns:xsi="y"><a:Header></a:Header><a:Body>${out
      ?? '<a:Fault><a:Code><a:Value>a:Sender</a:Value></a:Code><a:Reason><a:Text>The class does not exist.</a:Text></a:Reason></a:Fault>'}</a:Body></a:Envelope>`);
  };

  function authorized(req) {
    const h = req.headers.authorization;
    if (!h) return false;
    const f = Object.fromEntries([...h.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)].map((m) => [m[1], m[2] ?? m[3]]));
    if (!nonces.has(f.nonce)) return false;
    const ok = f.response === md5(`${md5(`${user}:${realm}:${password}`)}:${f.nonce}:${f.nc}:${f.cnonce}:auth:${md5(`POST:${f.uri}`)}`);
    if (!ok) dev.failedLogins++;
    return ok;
  }

  const fields = (o) => Object.entries(o).map(([k, v]) => [v].flat().map((x) =>
    `<g:${k}>${x && typeof x === 'object' ? fields(x) : escapeXml(x)}</g:${k}>`).join('')).join('');

  function run(cls, op, body, uri) {
    const s = state[cls];
    if (op === 'Get') { if (!s) throw 0; return `<g:${cls}>${fields([s].flat()[0])}</g:${cls}>`; }
    if (op === 'Put') {
      const sent = toObject(body.children[0]);
      // Real AMT 9.1.1 refuses this while a picture is being transmitted.
      if (cls === 'IPS_OptInService' && dev.screenOpen?.()) throw 0;
      dev.calls.push([cls, 'Put', sent]);
      state[cls] = sent;
      return `<g:${cls}>${fields(sent)}</g:${cls}>`;
    }
    if (op === 'Enumerate') {
      if (!s) throw 0;
      const ctx = crypto.randomUUID();
      pulls.set(ctx, [s].flat().slice());
      return `<g:EnumerateResponse><g:EnumerationContext>${ctx}</g:EnumerationContext></g:EnumerateResponse>`;
    }
    if (op === 'Pull') {
      const ctx = toObject(body.children[0]).EnumerationContext;
      const rest = pulls.get(ctx);
      if (!rest) throw 0;
      const item = rest.shift();
      return `<g:PullResponse>${rest.length ? `<g:EnumerationContext>${ctx}</g:EnumerationContext>` : ''}<g:Items>${item ? `<h:${cls} xmlns:h="${uri}">${fields(item)}</h:${cls}>` : ''}</g:Items>${rest.length ? '' : '<g:EndOfSequence></g:EndOfSequence>'}</g:PullResponse>`;
    }
    const args = toObject(body.children[0]) || {};
    dev.calls.push([cls, op, args]);
    const rv = dev.nextReturnValue || (method(cls, op, args) ?? 0);
    dev.nextReturnValue = 0;
    const extra = typeof rv === 'object' ? rv : {};
    return `<g:${op}_OUTPUT>${fields(extra)}<g:ReturnValue>${typeof rv === 'object' ? 0 : rv}</g:ReturnValue></g:${op}_OUTPUT>`;
  }

  function method(cls, op, a) {
    const opt = state.IPS_OptInService;
    switch (`${cls}.${op}`) {
      case 'CIM_KVMRedirectionSAP.RequestStateChange': state[cls].EnabledState = String(a.RequestedState); return 0;
      case 'AMT_RedirectionService.RequestStateChange': state[cls].EnabledState = String(a.RequestedState); return 0;
      case 'CIM_PowerManagementService.RequestPowerStateChange':
        if (Number(a.PowerState) === 8 && (dev.screenOpen?.() || dev.consoleOpen?.() || dev.drivesOpen?.())) return 2; // as seen on AMT 9.1.1
        state.CIM_ServiceAvailableToElement[0].PowerState = String({ 8: 8 }[a.PowerState] ?? 2);
        dev.onPower?.(Number(a.PowerState));
        return 0;
      case 'IPS_OptInService.StartOptIn': opt.OptInState = '2'; dev.consentCode = '123456'; return 0;
      case 'IPS_OptInService.CancelOptIn': opt.OptInState = '0'; return 0;
      case 'IPS_OptInService.SendOptInCode':
        if (a.OptInCode !== dev.consentCode) return 2066;
        opt.OptInState = '3';
        return 0;
      case 'AMT_MessageLog.PositionToFirstRecord': return { IterationIdentifier: 1 };
      case 'AMT_MessageLog.GetRecords': {
        const at = Number(a.IterationIdentifier) - 1;
        const page = dev.state.log.slice(at, at + 2);
        return { IterationIdentifier: at + 1 + page.length, NoMoreRecords: at + 2 >= dev.state.log.length, RecordArray: page };
      }
      default: return 0;
    }
  }

  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  dev.port = server.address().port;
  dev.close = () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); };
  return dev;
}
