// Which keys produce a text, for the keyboard layout that is set on the remote PC.

const ROWS = [
  ['Backquote', 'Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal'],
  ['KeyQ', 'KeyW', 'KeyE', 'KeyR', 'KeyT', 'KeyY', 'KeyU', 'KeyI', 'KeyO', 'KeyP', 'BracketLeft', 'BracketRight'],
  ['KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG', 'KeyH', 'KeyJ', 'KeyK', 'KeyL', 'Semicolon', 'Quote', 'Backslash'],
  ['IntlBackslash', 'KeyZ', 'KeyX', 'KeyC', 'KeyV', 'KeyB', 'KeyN', 'KeyM', 'Comma', 'Period', 'Slash'],
];
// Characters in the order of ROWS; a space stands for "nothing here". dead: needs a space to appear by itself.
export const LAYOUTS = {
  de: {
    name: 'Deutsch',
    plain: ['^1234567890ß´', 'qwertzuiopü+', 'asdfghjklöä#', '<yxcvbnm,.-'],
    shift: ['°!"§$%&/()=?`', 'QWERTZUIOPÜ*', 'ASDFGHJKLÖÄ\'', '>YXCVBNM;:_'],
    altGr: ['  ²³   {[]}\\ ', '@ €        ~', '            ', '|      µ   '],
    dead: '^´`',
  },
  us: {
    name: 'Englisch (USA)',
    plain: ['`1234567890-=', 'qwertyuiop[]', 'asdfghjkl;\'\\', ' zxcvbnm,./'],
    shift: ['~!@#$%^&*()_+', 'QWERTYUIOP{}', 'ASDFGHJKL:"|', ' ZXCVBNM<>?'],
    altGr: [],
    dead: '',
  },
};

const HOLD = { plain: [], shift: ['ShiftLeft'], altGr: ['AltRight'] };
const COMMON = { ' ': 'Space', '\n': 'Enter', '\t': 'Tab' };

/** Returns the keys to press, each with the keys held meanwhile, and the characters the keyboard does not have. */
export function strokes(text, layout) {
  const l = LAYOUTS[layout];
  const map = new Map(Object.entries(COMMON).map(([c, code]) => [c, { code, hold: [] }]));
  for (const [level, hold] of Object.entries(HOLD)) {
    l[level].forEach((row, r) => [...row].forEach((c, i) => { if (!map.has(c)) map.set(c, { code: ROWS[r][i], hold }); }));
  }
  const keys = [];
  const missing = new Set();
  for (const c of text.replace(/\r\n?/g, '\n')) {
    if (!map.has(c)) { missing.add(c); continue; }
    keys.push(map.get(c));
    if (l.dead.includes(c)) keys.push(map.get(' '));
  }
  return { keys, missing: [...missing] };
}
