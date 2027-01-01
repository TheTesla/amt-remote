import { reference } from './wsman.js';
import { AmtError } from './errors.js';

const POWER_ON = 2; const POWER_RESET = 10; const POWER_OFF = 8;
const BOOT = { normal: {}, bios: { BIOSSetup: true }, cd: { UseIDER: true, IDERBootDevice: 1 }, floppy: { UseIDER: true, IDERBootDevice: 0 } };
const BOOT_DEFAULTS = {
  BIOSPause: false, BIOSSetup: false, BootMediaIndex: 0, ConfigurationDataReset: false, EnforceSecureBoot: false, FirmwareVerbosity: 0,
  ForcedProgressEvents: false, IDERBootDevice: 0, LockKeyboard: false, LockPowerButton: false, LockResetButton: false, LockSleepButton: false,
  ReflashBIOS: false, UseIDER: false, UseSOL: false, UseSafeMode: false, UserPasswordBypass: false,
};
const CONSENT_ALWAYS = 0xffffffff;

const FIRMWARE_ERRORS = ['Unbekannter Startfehler', 'Kein Arbeitsspeicher eingebaut', 'Kein nutzbarer Arbeitsspeicher', 'Festplatte oder Laufwerk defekt', 'Hauptplatine defekt', 'Diskettenlaufwerk defekt', 'Festplatten-Controller defekt', 'Tastatur defekt oder nicht angeschlossen', 'Kein startfähiges Medium gefunden', 'Grafikkarte defekt', 'Keine Grafikkarte gefunden', 'BIOS beschädigt', 'Falsche Prozessorspannung', 'Falscher Prozessortakt'];
const FIRMWARE_PROGRESS = ['Start läuft', 'Arbeitsspeicher wird geprüft', 'Festplatten werden geprüft', 'Weitere Prozessoren werden gestartet', 'Benutzeranmeldung im BIOS', 'BIOS-Einstellungen geöffnet', 'USB wird eingerichtet', 'PCI wird eingerichtet', 'Erweiterungs-BIOS wird gestartet', 'Grafik wird gestartet', 'Cache wird eingerichtet', 'SM-Bus wird eingerichtet', 'Tastatur-Controller wird gestartet', 'Management-Controller wird gestartet', 'Dockingstation angeschlossen', 'Dockingstation wird eingeschaltet', 'Dockingstation entfernt', 'Dockingstation wird ausgeschaltet', 'Betriebssystem wacht auf', 'Betriebssystem wird gestartet', 'Hauptplatine wird eingerichtet', 'Reserviert', 'Diskettenlaufwerk wird geprüft', 'Tastatur wird geprüft', 'Maus wird geprüft', 'Prozessor wird gestartet'];
const REDIRECTION_EVENTS = ['Serielle Konsole gestartet', 'Serielle Konsole beendet', 'Laufwerksumleitung gestartet', 'Laufwerksumleitung beendet'];

/** What the remote control does with a PC, in terms the user interface needs. */
export class AmtDevice {
  #w; #version;
  constructor(wsman) { this.#w = wsman; }

  /** Like get(), but null when the device does not know the class. */
  async #optional(cls, how = 'get') {
    try { return await this.#w[how](cls); } catch (e) { if (e.code === 'FAULT') return null; throw e; }
  }

  async status() {
    const redirection = await this.#w.get('AMT_RedirectionService');
    const kvm = await this.#optional('CIM_KVMRedirectionSAP');
    const settings = kvm && await this.#optional('IPS_KVMRedirectionSettingData');
    const optIn = await this.#optional('IPS_OptInService');
    this.#version ??= (await this.#w.enumerate('CIM_SoftwareIdentity')).find((s) => s.InstanceID === 'AMT')?.VersionString ?? null;

    const listening = redirection.ListenerEnabled === 'true';
    const bits = Number(redirection.EnabledState);
    const onOff = (v) => (listening && v ? 'on' : 'off');
    const kvmOn = ['2', '6'].includes(kvm?.EnabledState);
    const policy = Number(optIn?.OptInRequired ?? 0);
    const state = Number(optIn?.OptInState ?? 0);
    return {
      version: this.#version,
      power: await this.#power(),
      features: {
        screen: !kvm ? 'missing' : settings?.EnabledByMEBx === 'false' ? 'blocked' : onOff(kvmOn),
        serial: onOff(bits & 2),
        drives: onOff(bits & 1),
      },
      consent: {
        policy: policy === 0 ? 'none' : policy === CONSENT_ALWAYS ? 'always' : 'screen',
        granted: state === 3 || state === 4,
        waiting: state === 1 || state === 2,
        changeable: optIn?.CanModifyOptInPolicy === '1',
      },
    };
  }

  async #power() {
    const state = Number((await this.#w.enumerate('CIM_ServiceAvailableToElement'))[0]?.PowerState);
    if (state === 2) return 'on';
    if (state === 3 || state === 4) return 'sleep';
    if (state === 7) return 'hibernate';
    return [6, 8, 9, 12, 13].includes(state) ? 'off' : 'unknown';
  }

  /** Switches screen, serial console and drive redirection on. */
  async enableFeatures() {
    const service = await this.#w.get('AMT_RedirectionService');
    const both = 32768 + 1 + 2;
    await this.#w.invoke('AMT_RedirectionService', 'RequestStateChange', { RequestedState: both });
    if (await this.#optional('CIM_KVMRedirectionSAP')) await this.#w.invoke('CIM_KVMRedirectionSAP', 'RequestStateChange', { RequestedState: 2 });
    await this.#w.put('AMT_RedirectionService', { ...service, EnabledState: both, ListenerEnabled: true });
  }

  /** action: on, off, reset. boot: normal, bios, cd, floppy; applies to the next start only.
   *  serial: also send the BIOS text output to the serial console. */
  async power(action, boot = 'normal', { serial = false } = {}) {
    if (!['on', 'off', 'reset'].includes(action) || !Object.hasOwn(BOOT, boot)) throw new AmtError('INPUT', 'Unbekannte Aktion.');
    let request = { on: POWER_ON, off: POWER_OFF, reset: POWER_RESET }[action];
    if (action !== 'off') {
      if (action === 'reset' && await this.#power() !== 'on') request = POWER_ON;
      await this.#prepareBoot({ ...BOOT[boot], UseSOL: serial });
    }
    const args = { PowerState: request, ManagedElement: reference('CIM_ComputerSystem', { CreationClassName: 'CIM_ComputerSystem', Name: 'ManagedSystem' }) };
    // The device refuses to switch off while a picture is open, and notices the end of one a little late.
    for (let attempt = 1; ; attempt++) {
      try { return await this.#w.invoke('CIM_PowerManagementService', 'RequestPowerStateChange', args); } catch (e) {
        if (action !== 'off' || e.code !== 'RETURN_VALUE') throw e;
        if (attempt === 5) throw new AmtError('POWER_BUSY', 'Der PC lehnt das Ausschalten ab. Das passiert, solange irgendwo sein Bildschirm übertragen wird, seine Konsole offen oder ein Image eingebunden ist.');
      }
      await new Promise((r) => { setTimeout(r, 400); });
    }
  }

  async #prepareBoot(options) {
    const current = await this.#w.get('AMT_BootSettingData');
    await this.#w.invoke('CIM_BootConfigSetting', 'ChangeBootOrder'); // clears a forced boot device
    const known = Object.entries({ ...BOOT_DEFAULTS, ...options }).filter(([k]) => k in current);
    await this.#w.put('AMT_BootSettingData', { ...current, ...Object.fromEntries(known) });
    await this.#w.invoke('CIM_BootService', 'SetBootConfigRole', {
      BootConfigSetting: reference('CIM_BootConfigSetting', { InstanceID: 'Intel(r) AMT: Boot Configuration 0' }), Role: 1,
    });
  }

  /** Without the code, the AMT password alone protects the screen. Meant for PCs nobody sits at. */
  async setConsentRequired(required) {
    const service = await this.#w.get('IPS_OptInService');
    if (service.CanModifyOptInPolicy !== '1') throw new AmtError('CONSENT_LOCKED', 'Dieser PC lässt die Zustimmungspflicht nur an ihm selbst ändern.');
    // The device refuses while a picture is open, and notices the end of one a little late.
    for (let attempt = 1; ; attempt++) {
      try { return await this.#w.put('IPS_OptInService', { ...service, OptInRequired: required ? 1 : 0 }); } catch (e) {
        if (e.code !== 'FAULT') throw e;
        if (attempt === 5) throw new AmtError('CONSENT_BUSY', 'Das geht nicht, solange der Bildschirm übertragen wird. Bitte zuerst alle Bildübertragungen beenden.');
      }
      await new Promise((r) => { setTimeout(r, 400); });
    }
  }

  /** Makes the PC show a six-digit code on its own monitor. */
  requestConsent() { return this.#w.invoke('IPS_OptInService', 'StartOptIn'); }
  cancelConsent() { return this.#w.invoke('IPS_OptInService', 'CancelOptIn'); }
  async submitConsent(code) {
    if (!/^\d{6}$/.test(code)) throw new AmtError('INPUT', 'Der Code besteht aus sechs Ziffern.');
    try {
      await this.#w.invoke('IPS_OptInService', 'SendOptInCode', { OptInCode: code });
    } catch (e) {
      if (e.code === 'RETURN_VALUE') throw new AmtError('CONSENT_WRONG', 'Der Code wurde nicht angenommen. Bitte vergleichen oder einen neuen anfordern.');
      throw e;
    }
  }

  async hardware() {
    const one = async (cls) => this.#optional(cls);
    const many = async (cls) => (await this.#optional(cls, 'enumerate')) ?? [];
    const box = (o) => o && { vendor: o.Manufacturer, model: o.Model, version: o.Version, serial: o.SerialNumber };
    const chassis = await one('CIM_Chassis');
    const card = await one('CIM_Card');
    const bios = await one('CIM_BIOSElement');
    // Derived classes are mixed into these lists, so they are filtered by class or name.
    const chips = (await many('CIM_Chip')).filter((c) => c.$class === 'CIM_Chip' && c.Version);
    const cpus = await many('CIM_Processor');
    const packages = (await many('CIM_PhysicalPackage')).filter((p) => p.$class === 'CIM_PhysicalPackage' && p.Model && p.CreationClassName !== 'CIM_Card');
    return {
      system: box(chassis),
      board: box(card),
      bios: bios && { vendor: bios.Manufacturer, version: bios.Version, date: bios.ReleaseDate?.Datetime?.slice(0, 10) ?? null },
      processors: cpus.map((c, i) => ({ name: chips[i]?.Version ?? null, maxMhz: Number(c.MaxClockSpeed) })),
      memory: (await many('CIM_PhysicalMemory')).map((m) => ({ slot: m.BankLabel, bytes: Number(m.Capacity), vendor: m.Manufacturer, part: m.PartNumber })),
      disks: (await many('CIM_MediaAccessDevice')).map((d, i) => ({ model: packages[i]?.Model ?? null, bytes: Number(d.MaxMediaSize) * 1000 })),
    };
  }

  /** Newest entry first. Times are as the device's clock shows them; it has no time zone. */
  async eventLog() {
    const records = [];
    let { IterationIdentifier: at } = await this.#w.invoke('AMT_MessageLog', 'PositionToFirstRecord');
    for (let page = 0; page < 50; page++) {
      const r = await this.#w.invoke('AMT_MessageLog', 'GetRecords', { IterationIdentifier: at, MaxReadRecords: 390 });
      records.push(...[r.RecordArray ?? []].flat().filter(Boolean));
      if (r.NoMoreRecords !== 'false') break;
      at = r.IterationIdentifier;
    }
    return records.map((r) => decodeEvent(Buffer.from(r, 'base64'))).filter(Boolean).sort((a, b) => b.time.localeCompare(a.time));
  }
}

function decodeEvent(b) {
  if (b.length < 21) return null;
  const seconds = b.readUInt32LE(0);
  if (!seconds || seconds === 0xffffffff) return null;
  const [sensor, , offset, , severity] = b.subarray(5);
  const data = b.subarray(13);
  const progress = sensor === 15 && offset === 2;
  let text;
  if (sensor === 15 && data[0] !== 235) {
    if (offset === 0) text = FIRMWARE_ERRORS[data[1]];
    else if (offset !== 3 && offset !== 5) text = FIRMWARE_PROGRESS[data[1]];
  } else if (sensor === 5 && offset === 0) text = 'Gehäuse wurde geöffnet';
  else if (sensor === 192 && data[0] === 170 && data[1] === 48) text = REDIRECTION_EVENTS[data[2]];
  return {
    time: new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' '),
    severity: progress ? 'info' : severity >= 16 ? 'critical' : severity >= 8 ? 'warning' : 'info',
    text: text ?? `Ereignis ${sensor}/${offset} (${data.toString('hex')})`,
  };
}
