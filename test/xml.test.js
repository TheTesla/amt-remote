import test from 'node:test';
import assert from 'node:assert/strict';
import { parseXml, toObject, escapeXml } from '../src/xml.js';

const obj = (s) => toObject(parseXml(s));

test('drops namespace prefixes and decodes entities', () => {
  assert.deepEqual(obj('<?xml version="1.0"?><a:E xmlns:a="x"><a:V>1 &lt; 2 &amp; &#65;&#x42;</a:V></a:E>'), { V: '1 < 2 & AB' });
});

test('repeated elements become an array', () => {
  assert.deepEqual(obj('<E><V>1</V><V>2</V><W>3</W></E>'), { V: ['1', '2'], W: '3' });
});

test('empty, self-closing and nil elements', () => {
  assert.deepEqual(obj('<E><A/><B></B><C xsi:nil="true"/></E>'), { A: '', B: '', C: null });
});

test('keeps attributes reachable', () => {
  assert.equal(parseXml('<E><S Name="a&quot;b">x</S></E>').children[0].attrs.Name, 'a"b');
});

test('rejects malformed documents', () => {
  for (const bad of ['', 'nope', '<a><b></a>', '<a>']) assert.throws(() => parseXml(bad), /XML/);
});

test('escapes text so values cannot inject markup', () => {
  assert.equal(escapeXml(`<a b="c">&'`), '&lt;a b=&quot;c&quot;&gt;&amp;&apos;');
});
