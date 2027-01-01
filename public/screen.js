import { RfbClient, keysymFor } from '/rfb.js';

const COMBOS = { cad: ['ControlLeft', 'AltLeft', 'Delete'], win: ['MetaLeft'], altf4: ['AltLeft', 'F4'] };

/** Live picture on a canvas, plus mouse and keyboard. */
export class ScreenView {
  #canvas; #ctx; #ws = null; #rfb = null; #pressed = new Map(); #buttons = 0; #move = null; #wheel = 0; #on; #typing = null;

  /** Callbacks: onState('connecting' | 'live' | 'closed', message), onSize(w, h) */
  constructor(canvas, callbacks) {
    this.#canvas = canvas;
    this.#ctx = canvas.getContext('2d', { alpha: false });
    this.#on = callbacks;
    canvas.addEventListener('keydown', (e) => this.#key(e, true));
    canvas.addEventListener('keyup', (e) => this.#key(e, false));
    canvas.addEventListener('blur', () => this.releaseKeys());
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    canvas.addEventListener('pointerdown', (e) => { canvas.focus(); canvas.setPointerCapture(e.pointerId); this.#button(e, true); });
    canvas.addEventListener('pointerup', (e) => this.#button(e, false));
    canvas.addEventListener('pointercancel', () => { this.#buttons = 0; if (this.#move) this.#flush(); });
    canvas.addEventListener('pointermove', (e) => this.#pointer(e));
    canvas.addEventListener('wheel', (e) => this.#scroll(e), { passive: false });
  }

  get active() { return !!this.#ws; }

  connect(session, { lowColour = false } = {}) {
    this.disconnect();
    const ws = new WebSocket(`ws://${location.host}/ws/screen?session=${encodeURIComponent(session)}`);
    ws.binaryType = 'arraybuffer';
    this.#ws = ws;
    let reason = null;
    const rfb = new RfbClient({
      lowColour,
      send: (b) => { if (ws.readyState === WebSocket.OPEN) ws.send(b); },
      onResize: (w, h) => { this.#canvas.width = w; this.#canvas.height = h; this.#on.onSize(w, h); },
      onReady: () => this.#on.onState('live'),
      onTile: (x, y, w, h, rgba) => this.#ctx.putImageData(new ImageData(rgba, w, h), x, y),
      onError: (message) => { reason = message; ws.close(); },
    });
    this.#rfb = rfb;
    this.#on.onState('connecting');
    ws.onmessage = ({ data }) => {
      if (typeof data === 'string') {
        reason ??= JSON.parse(data).error.message;
        if (rfb.stage === 'init') reason = 'Der PC liefert kein Bild. Das passiert, wenn eine separate Grafikkarte statt der Intel-Grafik aktiv ist oder kein Monitor angeschlossen ist.';
      } else rfb.feed(new Uint8Array(data));
    };
    ws.onclose = () => {
      if (this.#ws !== ws) return;
      this.#ws = this.#rfb = null;
      this.#pressed.clear();
      this.#on.onState('closed', reason ?? 'Die Bildübertragung wurde beendet.');
    };
  }

  disconnect() {
    this.releaseKeys();
    const ws = this.#ws;
    this.#ws = this.#rfb = null;
    ws?.close();
  }

  /** Presses a combination, or a single key by its code, like a finger: a BIOS can miss a key that is released at once. */
  async press(name) {
    const rfb = this.#rfb;
    const keys = (COMBOS[name] ?? [name]).map((code) => keysymFor({ code }));
    keys.forEach((k) => rfb?.key(k, true));
    await new Promise((r) => { setTimeout(r, 120); });
    if (rfb === this.#rfb) keys.reverse().forEach((k) => rfb?.key(k, false));
  }

  /** Types the keys from strokes(). progress(n) reports each one. Resolves to false when stopped or disconnected. */
  async type(keys, progress) {
    const rfb = this.#rfb;
    const run = this.#typing = {};
    const pause = () => new Promise((r) => { setTimeout(r, 20); });
    for (const [i, { code, hold }] of keys.entries()) {
      if (!rfb || rfb !== this.#rfb || this.#typing !== run) return false;
      const all = [...hold.map((h) => keysymFor({ code: h })), keysymFor({ code, shiftKey: hold.includes('ShiftLeft') })];
      all.forEach((k) => rfb.key(k, true));
      await pause();
      all.reverse().forEach((k) => rfb.key(k, false));
      await pause();
      progress(i + 1);
    }
    return true;
  }
  stopTyping() { this.#typing = null; }

  /** Otherwise a key held while switching windows would stay pressed on the PC. */
  releaseKeys() {
    for (const k of this.#pressed.values()) this.#rfb?.key(k, false);
    this.#pressed.clear();
  }

  #key(e, down) {
    const keysym = this.#pressed.get(e.code) ?? keysymFor(e);
    if (keysym === undefined || !this.#rfb) return;
    e.preventDefault();
    if (!down && !this.#pressed.delete(e.code)) return;
    if (down) this.#pressed.set(e.code, keysym);
    this.#rfb.key(keysym, down);
  }

  #position(e) {
    const r = this.#canvas.getBoundingClientRect();
    return [(e.clientX - r.left) * this.#canvas.width / r.width, (e.clientY - r.top) * this.#canvas.height / r.height];
  }

  /** At most one movement per frame, so a slow device is not flooded. */
  #pointer(e) {
    const scheduled = this.#move;
    this.#move = this.#position(e);
    if (!scheduled) requestAnimationFrame(() => { if (this.#move) this.#flush(); });
  }

  #flush(extra = 0) {
    this.#last = this.#move ?? this.#last;
    this.#move = null;
    this.#rfb?.pointer(...this.#last, this.#buttons | extra);
  }
  #last = [0, 0];

  #button(e, down) {
    if (e.button > 2) return;
    e.preventDefault();
    const bit = 1 << e.button; // left 1, middle 2, right 4, same as RFB
    this.#buttons = down ? this.#buttons | bit : this.#buttons & ~bit;
    this.#move = this.#position(e);
    this.#flush();
  }

  #scroll(e) {
    e.preventDefault();
    this.#wheel += e.deltaMode === 0 ? e.deltaY : e.deltaY * 40;
    this.#move = this.#position(e);
    for (let i = 0; Math.abs(this.#wheel) >= 40 && i < 5; i++) {
      const up = this.#wheel < 0;
      this.#flush(up ? 8 : 16);
      this.#flush();
      this.#wheel += up ? 40 : -40;
    }
    if (Math.abs(this.#wheel) >= 40) this.#wheel = 0;
  }
}
