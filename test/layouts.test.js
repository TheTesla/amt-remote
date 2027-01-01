import test from 'node:test';
import assert from 'node:assert/strict';
import { strokes, LAYOUTS } from '../public/layouts.js';

const keys = (text, layout) => strokes(text, layout).keys.map((k) => [...k.hold, k.code].join('+'));

test('the same text needs other keys on a German and a US keyboard', () => {
  assert.deepEqual(keys('zY-/', 'de'), ['KeyY', 'ShiftLeft+KeyZ', 'Slash', 'ShiftLeft+Digit7']);
  assert.deepEqual(keys('zY-/', 'us'), ['KeyZ', 'ShiftLeft+KeyY', 'Minus', 'Slash']);
  assert.deepEqual(keys('@{\\|€', 'de'), ['AltRight+KeyQ', 'AltRight+Digit7', 'AltRight+Minus', 'AltRight+IntlBackslash', 'AltRight+KeyE']);
  assert.deepEqual(keys('@{\\|', 'us'), ['ShiftLeft+Digit2', 'ShiftLeft+BracketLeft', 'Backslash', 'ShiftLeft+Backslash']);
});

test('German accent keys need a space to give the character itself', () => {
  assert.deepEqual(keys('^`', 'de'), ['Backquote', 'Space', 'ShiftLeft+Equal', 'Space']);
  assert.deepEqual(keys('^`', 'us'), ['ShiftLeft+Digit6', 'Backquote']);
});

test('line ends and tabs become keys', () => {
  assert.deepEqual(keys('a\r\nb\n\tc', 'us'), ['KeyA', 'Enter', 'KeyB', 'Enter', 'Tab', 'KeyC']);
});

test('names every character the keyboard does not have, once', () => {
  assert.deepEqual(strokes('aß€ß\0', 'us').missing, ['ß', '€', '\0']);
  assert.deepEqual(strokes('😀a', 'de').missing, ['😀']);
});

test('all printable ASCII characters can be typed with every layout', () => {
  const ascii = Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)).join('');
  for (const layout of Object.keys(LAYOUTS)) assert.deepEqual(strokes(ascii, layout).missing, [], layout);
  assert.deepEqual(strokes('äöüÄÖÜß§°²³µ', 'de').missing, []);
});
