import { Terminal } from '/vendor/xterm.mjs';
import { ScreenView } from '/screen.js';
import { LAYOUTS, strokes } from '/layouts.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const POWER = { on: 'Eingeschaltet', off: 'Ausgeschaltet', sleep: 'Energiesparmodus', hibernate: 'Ruhezustand', unknown: 'Zustand unbekannt' };

let hosts = [];
let plugins = [];
let current = null; // { id, host, status, drives }
let tab = 'screen';

/** Creates an element; strings become text, never markup. */
function el(name, props = {}, ...children) {
  const e = document.createElement(name);
  for (const [k, v] of Object.entries(props)) if (k in e) e[k] = v; else e.setAttribute(k, v);
  e.append(...children.filter((c) => c !== null && c !== undefined));
  return e;
}

async function api(method, url, body) {
  let r;
  try {
    r = await fetch(`/api${url}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  } catch { throw new Error('Das Programm antwortet nicht. Läuft es noch?'); }
  const data = await r.json();
  if (!r.ok) throw Object.assign(new Error(data.error.message), data.error);
  return data;
}
const device = (method, url, body) => api(method, `/sessions/${current.id}${url}`, body);

/* ---------- dialogs ---------- */

/** Shows a dialog. submit() may throw; its message is shown and the dialog stays open. Resolves to null when cancelled. */
function ask({ title, content = [], ok, cancel = 'Abbrechen', submit = () => true, danger = false }) {
  const d = $('#dialog');
  const form = $('form', d);
  const error = $('.error', d);
  const button = $('[value=ok]', d);
  $('h2', d).textContent = title;
  $('.content', d).replaceChildren(...content);
  button.textContent = ok ?? '';
  $('[value=cancel]', d).textContent = cancel;
  button.hidden = !ok;
  button.classList.toggle('danger', danger);
  error.hidden = true;
  return new Promise((resolve) => {
    const finish = (v) => { form.onsubmit = d.onclose = null; if (d.open) d.close(); $('.content', d).replaceChildren(); resolve(v); };
    form.onsubmit = async (e) => {
      e.preventDefault();
      button.disabled = true;
      error.hidden = true;
      try { finish(await submit()); } catch (x) { error.textContent = x.message; error.hidden = false; } finally { button.disabled = false; }
    };
    $('[value=cancel]', d).onclick = () => finish(null);
    // The event arrives late, possibly when the next dialog is already open.
    d.onclose = () => { if (!d.open) finish(null); };
    ask.finish = finish;
    d.showModal();
    ($('input, textarea, select', d) ?? button).focus();
  });
}
const field = (label, input, hint) => el('label', { className: 'field' }, label, input, hint ? el('span', { className: 'hint' }, hint) : null);
const text = (...t) => el('p', {}, ...t);

function notify(message, action) {
  $('#notice').hidden = !message;
  $('#notice-text').textContent = message ?? '';
  const b = $('#notice-action');
  b.hidden = !action;
  if (action) { b.textContent = action.label; b.onclick = action.run; }
}
/** A message that goes away by itself. */
function notifyBriefly(message) {
  notify(message);
  setTimeout(() => { if ($('#notice-text').textContent === message) notify(null); }, 6000);
}
/** Runs an action of a button: blocks the button meanwhile and shows errors. */
const guarded = (button, fn) => async () => {
  button.disabled = true;
  try { await fn(); } catch (e) { notify(e.message); if (e.code === 'GONE') leave(); } finally { button.disabled = false; render(); }
};

/* ---------- PC list ---------- */

function renderHosts() {
  $('#hosts').replaceChildren(...hosts.map((h) => el('li', { className: current?.host.id === h.id ? 'active' : '' },
    el('button', { className: 'open', onclick: () => login(h) }, h.name, el('span', {}, h.address)),
    el('button', { className: 'remove', title: `${h.name} aus der Liste entfernen`, onclick: () => removeHost(h) }, 'Entfernen'))));
}

async function addHost() {
  const address = el('input', { required: true, placeholder: '192.168.1.50', autocomplete: 'off' });
  const name = el('input', { autocomplete: 'off' });
  const user = el('input', { value: 'admin', required: true, autocomplete: 'off' });
  const tls = el('select', {}, el('option', { value: '' }, 'Unverschlüsselt (Standard bei Haswell)'), el('option', { value: '1' }, 'TLS'));
  const host = await ask({
    title: 'PC hinzufügen', ok: 'Hinzufügen',
    content: [field('IP-Adresse oder Name des PCs', address), field('Bezeichnung (optional)', name), field('AMT-Benutzer', user),
      field('Verbindung', tls, 'Unverschlüsselt kann im selben Netz mitgelesen werden. TLS geht nur, wenn es auf dem PC eingerichtet ist.')],
    submit: () => api('POST', '/hosts', { address: address.value.trim(), name: name.value.trim(), user: user.value.trim(), tls: !!tls.value }),
  });
  if (!host) return;
  hosts.push(host);
  renderHosts();
  login(host);
}

async function removeHost(h) {
  const yes = await ask({ title: 'PC entfernen?', ok: 'Entfernen', content: [text(`${h.name} wird nur aus dieser Liste entfernt.`)] });
  if (!yes) return;
  if (current?.host.id === h.id) await disconnect();
  await api('DELETE', `/hosts/${h.id}`);
  hosts = hosts.filter((x) => x.id !== h.id);
  renderHosts();
}

async function login(h) {
  if (current?.host.id === h.id) return;
  const password = el('input', { type: 'password', required: true, autocomplete: 'off' });
  const certificate = el('div');
  let trust;
  const session = await ask({
    title: `Mit ${h.name} verbinden`, ok: 'Verbinden',
    content: [field(`AMT-Passwort für ${h.user}`, password, 'Wird nicht gespeichert.'), certificate],
    submit: async () => {
      try { return await api('POST', '/sessions', { hostId: h.id, password: password.value, trust }); } catch (e) {
        if (!e.fingerprint) throw e;
        trust = e.fingerprint;
        certificate.replaceChildren(text('Fingerabdruck des Zertifikats: ', el('code', {}, e.fingerprint)));
        throw new Error(`${e.message} Mit „Verbinden“ vertraust du diesem Zertifikat.`);
      }
    },
  });
  if (!session) return;
  if (current) await disconnect();
  enter({ id: session.id, host: h, status: session.status });
}

/* ---------- connection ---------- */

function enter(session) {
  current = { drives: null, ...session };
  sessionStorage.setItem('session', JSON.stringify({ id: session.id, hostId: session.host.id }));
  notify(null);
  $('#welcome').hidden = true;
  $('#device').hidden = false;
  $('#info').replaceChildren();
  terminal.reset();
  refreshDrives();
  show('screen');
}

function leave() {
  stopPressing();
  screen.disconnect();
  closeConsole();
  current = null;
  sessionStorage.removeItem('session');
  $('#device').hidden = true;
  $('#welcome').hidden = false;
  renderHosts();
}

async function disconnect() {
  const { id } = current;
  leave();
  await api('DELETE', `/sessions/${id}`).catch(() => {});
}

function setStatus(status) { current.status = status; render(); }

function render() {
  renderHosts();
  if (!current) return;
  const { status, host, drives } = current;
  $('#name').textContent = host.name;
  $('#power-state').textContent = POWER[status.power];
  $('#power-state').className = status.power;
  const on = status.power === 'on';
  $('#on').hidden = on;
  $('#off').hidden = $('#reset').hidden = !on;
  for (const kind of ['cd', 'floppy']) {
    const medium = drives?.[kind];
    const option = $(`#boot [value=${kind}]`);
    option.disabled = !medium;
    if (!medium && option.selected) $('#boot').value = 'normal';
    $(`[data-drive=${kind}] span`).textContent = medium ? `${medium.name} (${size(medium.bytesRead)} von ${size(medium.size)} gelesen)` : 'leer';
  }
  $('#detach').hidden = !drives?.attached;
  renderPlugins();
  $('#menu-key-label').hidden = $('#boot').value !== 'menu';
  for (const t of $$('[role=tab]')) t.setAttribute('aria-selected', t.dataset.tab === tab);
  for (const p of $$('.panel')) p.hidden = p.dataset.panel !== tab;
  renderStage();
}

const size = (b) => (b >= 1e9 ? `${(b / 1e9).toLocaleString('de', { maximumFractionDigits: 1 })} GB` : `${(b / 1e6).toLocaleString('de', { maximumFractionDigits: 1 })} MB`);

function show(name) {
  tab = name;
  render();
  if (name === 'screen') startScreen();
  if (name === 'console' && !consoleSocket) openConsole();
  if (name === 'info') loadInfo();
}

/* ---------- screen ---------- */

let screenState = 'closed';
let screenReason = null;
let liveSince = 0;
let startingUntil = 0; // a PC that is just starting may not show a picture yet
const screen = new ScreenView($('#screen'), {
  onState(state, message) {
    screenState = state;
    screenReason = message ?? null;
    if (state === 'live') { liveSince = Date.now(); $('#screen').focus(); }
    else $('#screen-info').textContent = '';
    // A picture that had been running can be lost when the PC restarts. Otherwise failures do not loop.
    if (state === 'closed' && (Date.now() < startingUntil || (liveSince && Date.now() - liveSince > 5000))) {
      const mine = current;
      setTimeout(() => { if (current && current === mine && screenState === 'closed') startScreen(true); }, 1500);
    }
    if (state === 'closed') liveSince = 0;
    renderStage();
  },
  onSize: (w, h) => { $('#screen-info').textContent = `${w} × ${h}`; },
});

const needsConsent = () => current.status.consent.policy !== 'none' && !current.status.consent.granted;

/** What keeps the screen from showing, with the button that solves it. */
function screenObstacle() {
  const { status } = current;
  if (status.features.screen === 'missing') return ['Dieser PC unterstützt keine Bildübertragung. Nötig sind volles vPro und die Intel-Grafik im Prozessor.'];
  if (status.features.screen === 'blocked') return ['Die Bildübertragung ist im BIOS-Menü (MEBx) des PCs gesperrt und lässt sich nur dort freigeben.'];
  if (status.features.screen === 'off') return ['Die Bildübertragung ist auf dem PC ausgeschaltet.', 'Einschalten', enableFeatures];
  if (status.power !== 'on') return ['Der PC ist nicht eingeschaltet.'];
  if (screenState === 'connecting') return ['Verbindung wird aufgebaut …'];
  if (needsConsent()) return [screenReason ?? 'Der PC verlangt eine Zustimmung. Er zeigt dazu einen Code auf seinem Monitor an. Für PCs ohne Person davor lässt sich das unter „Info“ abschalten.', 'Code anfordern', askConsent];
  return [screenReason ?? 'Nicht verbunden.', 'Verbinden', async () => startScreen(true)];
}

function renderStage() {
  if (!current) return;
  const live = screenState === 'live';
  $('#screen').hidden = !live;
  $('#stage-message').hidden = live;
  $$('.tools button[data-keys], #fkeys button, #type-text, #fullscreen').forEach((b) => { b.disabled = !live; });
  if (live) return;
  const [message, label, run] = screenObstacle();
  $('#stage-message p').textContent = message;
  const b = $('#stage-message button');
  b.hidden = !label;
  if (label) { b.textContent = label; b.onclick = guarded(b, run); }
}

function startScreen(retry = false) {
  const { status } = current;
  if (screen.active || (screenReason && !retry)) return;
  if (status.features.screen === 'on' && status.power === 'on' && !needsConsent()) screen.connect(current.id, { lowColour: $('#low-colour').checked });
}

function closeScreen() {
  screen.disconnect();
  screenState = 'closed';
  liveSince = 0;
}

async function enableFeatures() {
  setStatus(await device('POST', '/features'));
  startScreen(true);
}

async function askConsent() {
  setStatus(await device('POST', '/consent', { step: 'request' }));
  const code = el('input', { required: true, inputMode: 'numeric', pattern: '\\d{6}', maxLength: 6, autocomplete: 'off' });
  const status = await ask({
    title: 'Zustimmungscode eingeben', ok: 'Bestätigen',
    content: [field('Sechsstelliger Code', code, 'Der Code steht jetzt auf dem Monitor des PCs.')],
    submit: async () => (await device('POST', '/consent', { step: 'submit', code: code.value })),
  });
  if (!current) return;
  if (!status) return setStatus(await device('POST', '/consent', { step: 'cancel' }));
  screenReason = null;
  setStatus(status);
  startScreen(true);
}

$('#low-colour').onchange = () => { if (screen.active) screen.connect(current.id, { lowColour: $('#low-colour').checked }); };
const pressFor = (b, key) => { b.onclick = () => { screen.press(key); $('#screen').focus(); }; };
$$('[data-keys]').forEach((b) => pressFor(b, b.dataset.keys));
for (let n = 1; n <= 12; n++) {
  const b = el('button', { title: `F${n} auf dem PC drücken`, 'data-fkey': `F${n}` }, `F${n}`);
  pressFor(b, `F${n}`);
  $('#fkeys').append(b);
}
$('#type-text').onclick = async () => {
  const input = el('textarea', { required: true, rows: 4, spellcheck: false, autocomplete: 'off' });
  const layout = el('select', {}, ...Object.entries(LAYOUTS).map(([value, l]) => el('option', { value }, l.name)));
  layout.value = localStorage.getItem('layout') ?? 'de';
  const keys = await ask({
    title: 'Text auf dem PC tippen', ok: 'Tippen',
    content: [field('Text', input, 'Mit Strg+V einfügen. Ein Zeilenende wird als Enter getippt.'), field('Tastaturlayout auf dem PC', layout, 'BIOS und GRUB nutzen meist Englisch (USA).')],
    submit: () => {
      const { keys: found, missing } = strokes(input.value, layout.value);
      if (missing.length) throw new Error(`Diese Zeichen gibt es auf dieser Tastatur nicht: ${missing.join(' ')}`);
      localStorage.setItem('layout', layout.value);
      return found;
    },
  });
  if (!keys) return;
  stopPressing();
  $('#screen').focus();
  let typed = 0;
  const show = (n) => { typed = n; $('#notice-text').textContent = `Text wird getippt: ${n} von ${keys.length} Tasten`; };
  notify(' ', { label: 'Aufhören', run: () => { screen.stopTyping(); $('#screen').focus(); } });
  show(0);
  if (await screen.type(keys, show)) notify(null); else notifyBriefly(`Nach ${typed} von ${keys.length} Tasten aufgehört.`);
};
$('#fullscreen').onclick = async () => {
  await $('#stage').requestFullscreen();
  navigator.keyboard?.lock?.().catch(() => {}); // lets Esc and Alt+Tab through where supported
  $('#screen').focus();
};

/* ---------- serial console ---------- */

const terminal = new Terminal({ cols: 80, rows: 25, fontSize: 15, scrollback: 5000, theme: { background: '#0b0e0e' } });
terminal.open($('#terminal'));
let consoleSocket = null;
terminal.onData((d) => { if (consoleSocket?.readyState === WebSocket.OPEN) consoleSocket.send(new TextEncoder().encode(d)); });
terminal.onBinary((d) => { if (consoleSocket?.readyState === WebSocket.OPEN) consoleSocket.send(Uint8Array.from(d, (c) => c.charCodeAt(0))); });

function openConsole() {
  closeConsole();
  if (current.status.features.serial !== 'on') { $('#console-info').textContent = 'Die serielle Konsole ist auf dem PC ausgeschaltet.'; return; }
  const ws = new WebSocket(`ws://${location.host}/ws/serial?session=${encodeURIComponent(current.id)}`);
  ws.binaryType = 'arraybuffer';
  consoleSocket = ws;
  let reason = 'Konsole getrennt.';
  const info = (t) => { if (consoleSocket === ws) $('#console-info').textContent = t; };
  info('Verbindung wird aufgebaut …');
  ws.onopen = () => { info('Verbunden. Text erscheint, sobald BIOS oder Betriebssystem auf die serielle Schnittstelle schreiben.'); terminal.focus(); };
  ws.onmessage = ({ data }) => { if (typeof data === 'string') reason = JSON.parse(data).error.message; else terminal.write(new Uint8Array(data)); };
  ws.onclose = () => { info(reason); if (consoleSocket === ws) consoleSocket = null; };
}
function closeConsole() { const ws = consoleSocket; consoleSocket = null; ws?.close(); }
$('#console-connect').onclick = openConsole;

/* ---------- power ---------- */

let pressing = null;
/** Presses the key of the boot menu while the PC starts, until someone takes over here. */
function pressWhileStarting(key) {
  stopPressing();
  const end = Date.now() + 40000;
  pressing = setInterval(() => { if (Date.now() < end) screen.press(key); else stopPressing(); }, 500);
  notify(`${key === 'Escape' ? 'Esc' : key} wird beim Start immer wieder gedrückt, bis du im Bild selbst etwas drückst.`, { label: 'Aufhören', run: () => { stopPressing(); $('#screen').focus(); } });
}
function stopPressing() {
  if (!pressing) return;
  clearInterval(pressing);
  pressing = null;
  notify(null);
}
for (const event of ['keydown', 'pointerdown']) $('#screen').addEventListener(event, () => { stopPressing(); screen.stopTyping(); });
$('#menu-key').value = localStorage.getItem('menu-key') ?? 'F11';
$('#menu-key').onchange = () => localStorage.setItem('menu-key', $('#menu-key').value);
$('#boot').onchange = render;

async function power(action) {
  const choice = $('#boot').value;
  const plugin = plugins.find((p) => choice === `plugin:${p.id}`);
  const boot = plugin ? 'cd' : choice === 'menu' ? 'normal' : choice;
  const serial = tab === 'console';
  if (action !== 'on') {
    const yes = await ask({
      title: action === 'off' ? 'PC ausschalten?' : 'PC neu starten?', ok: action === 'off' ? 'Ausschalten' : 'Neu starten',
      content: [text('Das wirkt wie der Schalter am Gehäuse: Das Betriebssystem wird nicht heruntergefahren, und nicht gespeicherte Daten gehen verloren.')],
    });
    if (!yes) return;
  }
  stopPressing();
  if (action === 'off') { closeScreen(); closeConsole(); } // the PC refuses to switch off while one of them is open
  else if (plugin) await attach({ cd: plugin.installed.image }, 'now');
  try { setStatus(await device('POST', '/power', { action, boot, serial })); } catch (e) { if (action === 'off' && current) show(tab); throw e; }
  $('#boot').value = 'normal';
  notify(null);
  startingUntil = action === 'off' ? 0 : Date.now() + 60000;
  if (action !== 'off') {
    if (choice === 'menu' && tab !== 'screen') show('screen');
    if (tab === 'screen') { startScreen(true); $('#screen').focus(); }
    if (tab === 'console') { show('console'); terminal.focus(); }
    if (choice === 'menu') pressWhileStarting($('#menu-key').value);
    current.imageStart = ['cd', 'floppy'].includes(boot) ? { kind: boot, at: Date.now(), read: current.drives?.[boot]?.bytesRead } : null;
  }
  setTimeout(poll, 3000);
}
for (const a of ['on', 'off', 'reset']) $(`#${a}`).onclick = guarded($(`#${a}`), () => power(a));
$('#disconnect').onclick = disconnect;

/* ---------- drives ---------- */

async function pickFile(kind) {
  const list = el('div', { className: 'files' });
  const where = text();
  const use = el('button', { type: 'button' }, 'Diesen Ordner als CD einbinden');
  const open = async (dir) => {
    const r = await api('GET', `/files?dir=${encodeURIComponent(dir ?? '')}`);
    where.textContent = r.dir;
    const row = (name, folder, run, info) => el('button', { type: 'button', className: folder ? 'folder' : '', onclick: run }, name, info ? el('small', {}, info) : null);
    const go = (path) => () => open(path).catch((e) => { where.textContent = e.message; });
    list.replaceChildren(
      ...(r.parent ? [row('Übergeordneter Ordner', true, go(r.parent))] : []),
      ...r.entries.map((e) => row(e.name, e.folder, e.folder ? go(e.path) : () => { localStorage.setItem('folder', r.dir); ask.finish(e.path); }, e.folder ? null : size(e.size))),
    );
    use.onclick = () => { localStorage.setItem('folder', r.dir); ask.finish(r.dir); };
    if (!r.entries.length) list.append(text('Hier liegen keine Images (.iso, .img).'));
  };
  await open(localStorage.getItem('folder')).catch(() => open());
  return ask({ title: kind === 'cd' ? 'CD-Image wählen' : 'Disketten-Image wählen', content: [where, list, ...(kind === 'cd' ? [el('div', { className: 'row' }, use)] : [])] });
}

const chosen = {};
async function attach(wanted, start) {
  current.drives = await device('POST', '/drives', { ...wanted, start });
  for (const k of ['cd', 'floppy']) chosen[k] = wanted[k];
}
async function attachDrive(kind) {
  const file = await pickFile(kind);
  if (!file) return;
  const wanted = { ...(current.drives?.attached ? chosen : {}), [kind]: file };
  notify('Image wird eingebunden …');
  await attach(wanted, $('#at-reboot').checked ? 'reboot' : 'now');
  const done = $('#at-reboot').checked ? 'Das Image erscheint auf dem PC nach dem nächsten Start.' : 'Das Image ist eingebunden.';
  notifyBriefly(done);
}
for (const d of $$('[data-drive]')) { const b = $('button', d); b.onclick = guarded(b, () => attachDrive(d.dataset.drive)); }
$('#detach').onclick = guarded($('#detach'), async () => { current.drives = await device('DELETE', '/drives'); notify(null); });

async function refreshDrives() {
  const mine = current;
  const d = await device('GET', '/drives').catch(() => null);
  if (!d || current !== mine) return;
  if (current.drives?.attached && !d.attached && d.error) notify(d.error);
  current.drives = d;
  const start = current.imageStart;
  if (start && d[start.kind]?.bytesRead !== start.read) current.imageStart = null;
  else if (start && Date.now() - start.at > 90000) {
    current.imageStart = null;
    notify('Der PC hat das Image beim Start nicht gelesen. Vermutlich bietet sein BIOS das durchgereichte Laufwerk nicht zum Starten an.');
  }
  render();
}

/* ---------- plugins ---------- */

/** Installed plugins are offered as something to start from. */
function renderPlugins() {
  const wanted = plugins.filter((p) => p.installed).map((p) => [`plugin:${p.id}`, `${p.name} ${p.installed.version}`]);
  const shown = $$('#boot [value^="plugin:"]');
  if (JSON.stringify(shown.map((o) => [o.value, o.textContent])) === JSON.stringify(wanted)) return;
  shown.forEach((o) => o.remove());
  $('#boot').append(...wanted.map(([value, name]) => el('option', { value }, name)));
}

async function managePlugins() {
  const list = el('div');
  const draw = () => list.replaceChildren(...plugins.map((p) => {
    const state = text(p.installed ? `Version ${p.installed.version} ist installiert (${size(p.installed.size)}).` : 'Nicht installiert.');
    const button = (label, busy, method) => {
      const b = el('button', { type: 'button' }, label);
      b.onclick = async () => {
        $$('button', list).forEach((x) => { x.disabled = true; });
        state.textContent = busy;
        try {
          const now = await api(method, `/plugins/${p.id}`);
          plugins = plugins.map((x) => (x.id === p.id ? now : x));
          renderPlugins();
          draw();
        } catch (e) { draw(); $('.error', list).textContent = e.message; $('.error', list).hidden = false; }
      };
      return b;
    };
    return el('div', { className: 'plugin' }, el('h3', {}, p.name), text(p.description), state, el('p', { className: 'error', role: 'alert', hidden: true }),
      el('div', { className: 'row' }, button(p.installed ? 'Aktualisieren' : 'Installieren', 'Die neueste Version wird geladen …', 'POST'), p.installed ? button('Entfernen', 'Wird entfernt …', 'DELETE') : null));
  }));
  plugins = await api('GET', '/plugins');
  draw();
  await ask({ title: 'Plugins', cancel: 'Schließen', content: [list, text('Installierte Plugins stehen unter „Nächster Start“ zur Auswahl. Ihr Image wird dann als CD durchgereicht.')] });
}
$('#plugins').onclick = guarded($('#plugins'), managePlugins);

/* ---------- information ---------- */

const table = (rows) => el('table', {}, ...rows.filter(([, v]) => v).map(([k, v]) => el('tr', {}, el('th', {}, k), el('td', {}, v))));
/** Switch for the consent code. Turning it off is confirmed, because it removes a protection. */
function consentSwitch() {
  const { consent } = current.status;
  const box = el('input', { type: 'checkbox', id: 'consent-required', checked: consent.policy !== 'none', disabled: !consent.changeable });
  box.onchange = guarded(box, async () => {
    const required = box.checked;
    box.checked = !required; // until the PC has confirmed it
    if (!required && !await ask({
      title: 'Ohne Zustimmungscode?', ok: 'Abschalten',
      content: [text('Wer das AMT-Passwort kennt, sieht und steuert dann den Bildschirm, ohne dass am PC jemand zustimmt. Sinnvoll für Server.')],
    })) return;
    closeScreen(); // the PC refuses the change while a picture is open
    try { setStatus(await device('POST', '/consent', { step: 'policy', required })); } finally { startScreen(true); }
    box.checked = current.status.consent.policy !== 'none';
  });
  return el('label', {}, box, consent.changeable ? ' Zustimmungscode am Monitor verlangen' : ' Zustimmungscode am Monitor verlangen (nur am PC änderbar)');
}

async function loadInfo() {
  const target = $('#info');
  const mine = current;
  if (!target.childElementCount) target.replaceChildren(text('Wird geladen …'));
  try {
    const h = await device('GET', '/hardware');
    const log = await device('GET', '/log');
    if (current !== mine) return;
    const unit = (o) => o && table([['Hersteller', o.vendor], ['Modell', o.model], ['Version', o.version], ['Seriennummer', o.serial]]);
    target.replaceChildren(
      el('h3', {}, 'Gerät'), table([['AMT-Version', current.status.version], ['Adresse', current.host.address], ['BIOS', h.bios && `${h.bios.vendor} ${h.bios.version} (${h.bios.date ?? 'ohne Datum'})`]]),
      ...(h.system ? [el('h3', {}, 'System'), unit(h.system)] : []),
      ...(h.board ? [el('h3', {}, 'Hauptplatine'), unit(h.board)] : []),
      el('h3', {}, 'Bildschirm'), consentSwitch(),
      el('h3', {}, 'Prozessor, Speicher, Laufwerke'),
      table([...h.processors.map((p) => ['Prozessor', `${p.name ?? 'unbekannt'}, bis ${p.maxMhz} MHz`]), ...h.memory.map((m) => [m.slot, `${m.bytes / 2 ** 30} GB ${m.vendor} ${m.part}`]), ...h.disks.map((d) => ['Laufwerk', `${d.model ?? 'unbekannt'}, ${size(d.bytes)}`])]),
      el('h3', {}, 'Ereignisse'), log.length ? el('table', {}, ...log.slice(0, 200).map((e) => el('tr', {}, el('th', {}, e.time), el('td', { className: e.severity }, e.text)))) : text('Keine Einträge.'),
    );
  } catch (e) { target.replaceChildren(text(e.message)); }
}

/* ---------- start ---------- */

async function poll() {
  if (!current || document.hidden) return;
  const mine = current;
  try {
    const { status } = await device('GET', '');
    if (current !== mine) return;
    const wasOff = current.status.power !== 'on';
    setStatus(status);
    if (wasOff && status.power === 'on' && tab === 'screen') startScreen(true);
  } catch (e) { if (current !== mine) return; if (e.code === 'GONE') leave(); notify(e.message); }
}
setInterval(poll, 10000);
setInterval(() => { if (current?.drives?.attached && !document.hidden) refreshDrives(); }, 2000);

$('#quit').onclick = async () => {
  if (!await ask({ title: 'Programm beenden?', ok: 'Beenden', content: [text('Alle Verbindungen werden getrennt. Die PCs laufen weiter.')] })) return;
  if (current) leave();
  try { await api('POST', '/quit'); } catch (e) { return notify(e.message); }
  document.body.replaceChildren(el('aside'), el('main', {}, el('section', { id: 'welcome' }, el('h2', {}, 'Das Programm ist beendet.'), text('Dieses Fenster kann geschlossen werden.'))));
};
$('#add-host').onclick = addHost;
$$('[role=tab]').forEach((t) => { t.onclick = () => show(t.dataset.tab); });

plugins = await api('GET', '/plugins').catch(() => []);
hosts = await api('GET', '/hosts').catch((e) => { $('#welcome h2').textContent = e.message; return []; });
renderHosts();
const saved = JSON.parse(sessionStorage.getItem('session') ?? 'null');
const savedHost = hosts.find((h) => h.id === saved?.hostId);
if (savedHost) api('GET', `/sessions/${saved.id}`).then((s) => enter({ ...s, host: savedHost }), () => sessionStorage.removeItem('session'));
