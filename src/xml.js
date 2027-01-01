const NAMED = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e) => {
  if (e[0] !== '#') return NAMED[e] ?? all;
  const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return cp <= 0x10ffff ? String.fromCodePoint(cp) : all;
});

export const escapeXml = (s) => String(s).replace(/[<>&"']/g, (c) =>
  ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

const local = (name) => name.slice(name.indexOf(':') + 1);

/** Minimal parser for the XML that WS-Management uses. Namespace prefixes are dropped. */
export function parseXml(text) {
  const root = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<\/([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let last = 0;
  for (let m; (m = re.exec(text)); last = re.lastIndex) {
    if (m.index !== last) break;
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2] !== undefined) {
      if (stack.length < 2 || local(m[2]) !== top.name) throw new Error(`Ungültiges XML: </${m[2]}> passt nicht`);
      stack.pop();
    } else if (m[3] !== undefined) {
      const node = { name: local(m[3]), attrs: {}, children: [], text: '' };
      for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.attrs[local(a[1])] = unescape(a[2] ?? a[3]);
      top.children.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6] !== undefined) top.text += unescape(m[6]);
  }
  if (last !== text.length || stack.length !== 1 || root.children.length !== 1) throw new Error('Ungültiges XML vom Gerät');
  return root.children[0];
}

/** Leaf elements become strings, others objects; repeated names become arrays; xsi:nil becomes null. */
export function toObject(node) {
  if (node.attrs.nil === 'true') return null;
  if (!node.children.length) return node.text.trim();
  const out = {};
  for (const c of node.children) {
    const v = toObject(c);
    if (!Object.hasOwn(out, c.name)) out[c.name] = v;
    else if (Array.isArray(out[c.name])) out[c.name].push(v);
    else out[c.name] = [out[c.name], v];
  }
  return out;
}

export const find = (node, name) => node?.children.find((c) => c.name === name);
