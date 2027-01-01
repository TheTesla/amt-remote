import test from 'node:test';
import assert from 'node:assert/strict';
import { parseChallenge, digestHeader } from '../src/digest.js';

test('parses an AMT digest challenge', () => {
  const c = parseChallenge('Digest realm="Digest:A4070000000000000000000000000000", nonce="abc==",stale="false",qop="auth"');
  assert.equal(c.realm, 'Digest:A4070000000000000000000000000000');
  assert.equal(c.nonce, 'abc==');
  assert.equal(c.qop, 'auth');
});

test('picks auth when the device offers several qop values', () => {
  assert.equal(parseChallenge('Digest realm="r", nonce="n", qop="auth-int, auth"').qop, 'auth');
});

test('rejects challenges that are not digest', () => {
  assert.equal(parseChallenge('Basic realm="x"'), null);
  assert.equal(parseChallenge(undefined), null);
});

// Worked example from RFC 2617, section 3.5.
test('computes the RFC 2617 example response', () => {
  const h = digestHeader({
    user: 'Mufasa', password: 'Circle Of Life', method: 'GET', uri: '/dir/index.html',
    challenge: { realm: 'testrealm@host.com', nonce: 'dcd98b7102dd2f0e8b11d0f600bfb0c093', qop: 'auth', opaque: '5ccc069c403ebaf9f0171e9517f40e41' },
    nc: 1, cnonce: '0a4f113b',
  });
  assert.match(h, /response="6629fae49393a05397450978507c4ef1"/);
  assert.match(h, /nc=00000001/);
  assert.match(h, /opaque="5ccc069c403ebaf9f0171e9517f40e41"/);
});
