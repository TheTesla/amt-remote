//! What the remote control does with a PC, in terms the user interface needs.

use crate::{
    atapi::Bus,
    digest::hex,
    error::{Code, Error, Result},
    wsman::{Arg, Element, Wsman},
};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use time::{OffsetDateTime, macros::format_description};
use tokio::{sync::OnceCell, time::sleep};

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Power {
    On,
    Off,
    Sleep,
    Hibernate,
    Unknown,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Feature {
    On,
    Off,
    Blocked,
    Missing,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Policy {
    None,
    Screen,
    Always,
}

#[derive(Serialize)]
pub struct Features {
    screen: Feature,
    serial: Feature,
    drives: Feature,
}
#[derive(Serialize)]
pub struct Consent {
    policy: Policy,
    granted: bool,
    changeable: bool,
    waiting: bool,
}
#[derive(Serialize)]
pub struct Status {
    version: Option<String>,
    power: Power,
    features: Features,
    consent: Consent,
}
impl Status {
    /// AMT 11 replaced the IDE drives by USB ones.
    pub fn bus(&self) -> Bus {
        let major = self.version.as_deref().and_then(|v| v.split('.').next()?.parse::<u32>().ok());
        if major.is_some_and(|m| m >= 11) { Bus::Usb } else { Bus::Ide }
    }
}

#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    On,
    Off,
    Reset,
}

/// Where the next start comes from; applies once.
#[derive(Clone, Copy, PartialEq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Boot {
    #[default]
    Normal,
    Bios,
    Cd,
    Floppy,
}

#[derive(Serialize)]
pub struct Unit {
    vendor: Option<String>,
    model: Option<String>,
    version: Option<String>,
    serial: Option<String>,
}
#[derive(Serialize)]
pub struct Bios {
    vendor: Option<String>,
    version: Option<String>,
    date: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Processor {
    name: Option<String>,
    max_mhz: u64,
}
#[derive(Serialize)]
pub struct Memory {
    slot: Option<String>,
    bytes: u64,
    vendor: Option<String>,
    part: Option<String>,
}
#[derive(Serialize)]
pub struct Disk {
    model: Option<String>,
    bytes: u64,
}
#[derive(Serialize)]
pub struct Hardware {
    system: Option<Unit>,
    board: Option<Unit>,
    bios: Option<Bios>,
    processors: Vec<Processor>,
    memory: Vec<Memory>,
    disks: Vec<Disk>,
}

#[derive(Serialize, PartialEq, Debug)]
pub struct Event {
    time: String,
    severity: &'static str,
    text: String,
}

const BOOT_SWITCHES: [&str; 14] = [
    "BIOSPause",
    "BIOSSetup",
    "ConfigurationDataReset",
    "EnforceSecureBoot",
    "ForcedProgressEvents",
    "LockKeyboard",
    "LockPowerButton",
    "LockResetButton",
    "LockSleepButton",
    "ReflashBIOS",
    "UseIDER",
    "UseSOL",
    "UseSafeMode",
    "UserPasswordBypass",
];

pub struct Device {
    wsman: Wsman,
    version: OnceCell<Option<String>>,
}

impl Device {
    pub fn new(wsman: Wsman) -> Self {
        Self { wsman, version: OnceCell::new() }
    }

    pub async fn status(&self) -> Result<Status> {
        let w = &self.wsman;
        let redirection = w.get("AMT_RedirectionService").await?;
        let kvm = w.find("CIM_KVMRedirectionSAP").await?;
        let settings = if kvm.is_some() { w.find("IPS_KVMRedirectionSettingData").await? } else { None };
        let opt_in = w.find("IPS_OptInService").await?;
        let version = self
            .version
            .get_or_try_init(|| async {
                let list = w.list("CIM_SoftwareIdentity").await?;
                Ok::<_, Error>(list.iter().find(|s| s.get("InstanceID") == Some("AMT")).and_then(|s| s.owned("VersionString")))
            })
            .await?
            .clone();

        let listening = redirection.get("ListenerEnabled") == Some("true");
        let channels = redirection.number("EnabledState").unwrap_or(0);
        let on_off = |on: bool| if listening && on { Feature::On } else { Feature::Off };
        let screen = match &kvm {
            None => Feature::Missing,
            Some(_) if settings.as_ref().and_then(|s| s.get("EnabledByMEBx")) == Some("false") => Feature::Blocked,
            Some(k) => on_off(matches!(k.get("EnabledState"), Some("2" | "6"))),
        };
        let number = |n| opt_in.as_ref().and_then(|o| o.number(n)).unwrap_or(0);
        Ok(Status {
            version,
            power: self.power_state().await?,
            features: Features { screen, serial: on_off(channels & 2 != 0), drives: on_off(channels & 1 != 0) },
            consent: Consent {
                policy: match number("OptInRequired") {
                    0 => Policy::None,
                    0xffff_ffff => Policy::Always,
                    _ => Policy::Screen,
                },
                granted: matches!(number("OptInState"), 3 | 4),
                changeable: number("CanModifyOptInPolicy") == 1,
                waiting: matches!(number("OptInState"), 1 | 2),
            },
        })
    }

    async fn power_state(&self) -> Result<Power> {
        let list = self.wsman.list("CIM_ServiceAvailableToElement").await?;
        Ok(match list.first().and_then(|s| s.number("PowerState")) {
            Some(2) => Power::On,
            Some(3 | 4) => Power::Sleep,
            Some(7) => Power::Hibernate,
            Some(6 | 8 | 9 | 12 | 13) => Power::Off,
            _ => Power::Unknown,
        })
    }

    /// Switches screen, serial console and drive redirection on.
    pub async fn enable_features(&self) -> Result<()> {
        const BOTH: u32 = 32768 + 1 + 2;
        let mut service = self.wsman.get("AMT_RedirectionService").await?;
        self.wsman.invoke("AMT_RedirectionService", "RequestStateChange", &[("RequestedState", Arg::Text(BOTH.to_string()))]).await?;
        if self.wsman.find("CIM_KVMRedirectionSAP").await?.is_some() {
            self.wsman.invoke("CIM_KVMRedirectionSAP", "RequestStateChange", &[("RequestedState", Arg::Text("2".into()))]).await?;
        }
        service.set("EnabledState", BOTH);
        service.set("ListenerEnabled", true);
        self.wsman.put("AMT_RedirectionService", &service).await
    }

    /// `serial` also sends the BIOS text output to the serial console.
    pub async fn power(&self, action: Action, boot: Boot, serial: bool) -> Result<()> {
        let request = match action {
            Action::Off => 8,
            Action::On => 2,
            Action::Reset if self.power_state().await? == Power::On => 10,
            Action::Reset => 2,
        };
        if action != Action::Off {
            self.prepare_boot(boot, serial).await?;
        }
        let system = Arg::Object("CIM_ComputerSystem", &[("CreationClassName", "CIM_ComputerSystem"), ("Name", "ManagedSystem")]);
        let args = [("PowerState", Arg::Text(request.to_string())), ("ManagedElement", system)];
        // The device refuses to switch off while a picture is open, and notices the end of one a little late.
        for _ in 0..5 {
            match self.wsman.invoke("CIM_PowerManagementService", "RequestPowerStateChange", &args).await {
                Err(e) if action == Action::Off && e.code == Code::ReturnValue => sleep(Duration::from_millis(400)).await,
                r => return r.map(drop),
            }
        }
        Err(Error::new(
            Code::PowerBusy,
            "Der PC lehnt das Ausschalten ab. Das passiert, solange irgendwo sein Bildschirm übertragen wird, seine Konsole offen oder ein Image eingebunden ist.",
        ))
    }

    async fn prepare_boot(&self, boot: Boot, serial: bool) -> Result<()> {
        let mut settings = self.wsman.get("AMT_BootSettingData").await?;
        for name in BOOT_SWITCHES {
            settings.set(name, false);
        }
        for name in ["BootMediaIndex", "FirmwareVerbosity", "IDERBootDevice"] {
            settings.set(name, 0);
        }
        settings.set("UseSOL", serial);
        match boot {
            Boot::Normal => {}
            Boot::Bios => settings.set("BIOSSetup", true),
            Boot::Cd => {
                settings.set("UseIDER", true);
                settings.set("IDERBootDevice", 1);
            }
            Boot::Floppy => settings.set("UseIDER", true),
        }
        self.wsman.invoke("CIM_BootConfigSetting", "ChangeBootOrder", &[]).await?; // clears a forced boot device
        self.wsman.put("AMT_BootSettingData", &settings).await?;
        let config = Arg::Object("CIM_BootConfigSetting", &[("InstanceID", "Intel(r) AMT: Boot Configuration 0")]);
        self.wsman
            .invoke("CIM_BootService", "SetBootConfigRole", &[("BootConfigSetting", config), ("Role", Arg::Text("1".into()))])
            .await?;
        Ok(())
    }

    /// Without the code, the AMT password alone protects the screen. Meant for PCs nobody sits at.
    pub async fn set_consent_required(&self, required: bool) -> Result<()> {
        let mut service = self.wsman.get("IPS_OptInService").await?;
        if service.number("CanModifyOptInPolicy") != Some(1) {
            return Err(Error::new(Code::ConsentLocked, "Dieser PC lässt die Zustimmungspflicht nur an ihm selbst ändern."));
        }
        service.set("OptInRequired", u8::from(required));
        // The device refuses while a picture is open, and notices the end of one a little late.
        for _ in 0..5 {
            match self.wsman.put("IPS_OptInService", &service).await {
                Err(e) if e.code == Code::Fault => sleep(Duration::from_millis(400)).await,
                r => return r,
            }
        }
        Err(Error::new(
            Code::ConsentBusy,
            "Das geht nicht, solange der Bildschirm übertragen wird. Bitte zuerst alle Bildübertragungen beenden.",
        ))
    }

    /// Makes the PC show a six-digit code on its own monitor.
    pub async fn request_consent(&self) -> Result<()> {
        self.wsman.invoke("IPS_OptInService", "StartOptIn", &[]).await.map(drop)
    }
    pub async fn cancel_consent(&self) -> Result<()> {
        self.wsman.invoke("IPS_OptInService", "CancelOptIn", &[]).await.map(drop)
    }
    pub async fn submit_consent(&self, code: &str) -> Result<()> {
        if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err(Error::new(Code::Input, "Der Code besteht aus sechs Ziffern."));
        }
        match self.wsman.invoke("IPS_OptInService", "SendOptInCode", &[("OptInCode", Arg::Text(code.into()))]).await {
            Err(e) if e.code == Code::ReturnValue => {
                Err(Error::new(Code::ConsentWrong, "Der Code wurde nicht angenommen. Bitte vergleichen oder einen neuen anfordern."))
            }
            r => r.map(drop),
        }
    }

    /// Missing parts of the inventory do not hide the rest.
    pub async fn hardware(&self) -> Result<Hardware> {
        let w = &self.wsman;
        let unit = |e: Element| Unit {
            vendor: e.owned("Manufacturer"),
            model: e.owned("Model"),
            version: e.owned("Version"),
            serial: e.owned("SerialNumber"),
        };
        // Derived classes are mixed into these two lists, so they are filtered by class.
        let chips: Vec<_> =
            w.list("CIM_Chip").await?.into_iter().filter(|c| c.name == "CIM_Chip").filter_map(|c| c.owned("Version")).collect();
        let packages: Vec<_> = w
            .list("CIM_PhysicalPackage")
            .await?
            .into_iter()
            .filter(|p| p.name == "CIM_PhysicalPackage" && p.get("CreationClassName") != Some("CIM_Card"))
            .filter_map(|p| p.owned("Model"))
            .filter(|m| !m.is_empty())
            .collect();
        Ok(Hardware {
            system: w.find("CIM_Chassis").await?.map(unit),
            board: w.find("CIM_Card").await?.map(unit),
            bios: w.find("CIM_BIOSElement").await?.map(|b| Bios {
                vendor: b.owned("Manufacturer"),
                version: b.owned("Version"),
                date: b.child("ReleaseDate").and_then(|d| d.get("Datetime")?.get(..10)).map(str::to_owned),
            }),
            processors: w
                .list("CIM_Processor")
                .await?
                .iter()
                .enumerate()
                .map(|(i, c)| Processor { name: chips.get(i).cloned(), max_mhz: c.number("MaxClockSpeed").unwrap_or(0) })
                .collect(),
            memory: w
                .list("CIM_PhysicalMemory")
                .await?
                .iter()
                .map(|m| Memory {
                    slot: m.owned("BankLabel"),
                    bytes: m.number("Capacity").unwrap_or(0),
                    vendor: m.owned("Manufacturer"),
                    part: m.owned("PartNumber"),
                })
                .collect(),
            disks: w
                .list("CIM_MediaAccessDevice")
                .await?
                .iter()
                .enumerate()
                .map(|(i, d)| Disk { model: packages.get(i).cloned(), bytes: d.number("MaxMediaSize").unwrap_or(0) * 1000 })
                .collect(),
        })
    }

    /// Newest entry first. Times are as the device's clock shows them; it has no time zone.
    pub async fn event_log(&self) -> Result<Vec<Event>> {
        let first = self.wsman.invoke("AMT_MessageLog", "PositionToFirstRecord", &[]).await?;
        let mut position = first.owned("IterationIdentifier").unwrap_or_default();
        let mut events = Vec::new();
        for _ in 0..50 {
            let page = self
                .wsman
                .invoke(
                    "AMT_MessageLog",
                    "GetRecords",
                    &[("IterationIdentifier", Arg::Text(position)), ("MaxReadRecords", Arg::Text("390".into()))],
                )
                .await?;
            events.extend(
                page.children
                    .iter()
                    .filter(|c| c.name == "RecordArray")
                    .filter_map(|r| decode_event(&BASE64_STANDARD.decode(&r.text).ok()?)),
            );
            if page.get("NoMoreRecords") != Some("false") {
                break;
            }
            position = page.owned("IterationIdentifier").unwrap_or_default();
        }
        events.sort_by(|a, b| b.time.cmp(&a.time));
        Ok(events)
    }
}

const FIRMWARE_ERRORS: [&str; 14] = [
    "Unbekannter Startfehler",
    "Kein Arbeitsspeicher eingebaut",
    "Kein nutzbarer Arbeitsspeicher",
    "Festplatte oder Laufwerk defekt",
    "Hauptplatine defekt",
    "Diskettenlaufwerk defekt",
    "Festplatten-Controller defekt",
    "Tastatur defekt oder nicht angeschlossen",
    "Kein startfähiges Medium gefunden",
    "Grafikkarte defekt",
    "Keine Grafikkarte gefunden",
    "BIOS beschädigt",
    "Falsche Prozessorspannung",
    "Falscher Prozessortakt",
];
const FIRMWARE_PROGRESS: [&str; 26] = [
    "Start läuft",
    "Arbeitsspeicher wird geprüft",
    "Festplatten werden geprüft",
    "Weitere Prozessoren werden gestartet",
    "Benutzeranmeldung im BIOS",
    "BIOS-Einstellungen geöffnet",
    "USB wird eingerichtet",
    "PCI wird eingerichtet",
    "Erweiterungs-BIOS wird gestartet",
    "Grafik wird gestartet",
    "Cache wird eingerichtet",
    "SM-Bus wird eingerichtet",
    "Tastatur-Controller wird gestartet",
    "Management-Controller wird gestartet",
    "Dockingstation angeschlossen",
    "Dockingstation wird eingeschaltet",
    "Dockingstation entfernt",
    "Dockingstation wird ausgeschaltet",
    "Betriebssystem wacht auf",
    "Betriebssystem wird gestartet",
    "Hauptplatine wird eingerichtet",
    "Reserviert",
    "Diskettenlaufwerk wird geprüft",
    "Tastatur wird geprüft",
    "Maus wird geprüft",
    "Prozessor wird gestartet",
];
const REDIRECTION: [&str; 4] =
    ["Serielle Konsole gestartet", "Serielle Konsole beendet", "Laufwerksumleitung gestartet", "Laufwerksumleitung beendet"];

/// Record: time (4 bytes), address, sensor type, event type, offset, source, severity, sensor, entity, instance, data (8).
fn decode_event(b: &[u8]) -> Option<Event> {
    let (time, data) = (b.first_chunk::<4>()?, b.get(13..21)?);
    let seconds = u32::from_le_bytes(*time);
    if seconds == 0 || seconds == u32::MAX {
        return None;
    }
    let (sensor, offset, severity) = (b[5], b[7], b[9]);
    let pick = |list: &[&'static str], i: u8| list.get(usize::from(i)).copied();
    let text = match (sensor, offset) {
        (15, _) if data[0] == 235 => None,
        (15, 0) => pick(&FIRMWARE_ERRORS, data[1]),
        (15, o) if o != 3 && o != 5 => pick(&FIRMWARE_PROGRESS, data[1]),
        (5, 0) => Some("Gehäuse wurde geöffnet"),
        (192, _) if data[..2] == [170, 48] => pick(&REDIRECTION, data[2]),
        _ => None,
    };
    Some(Event {
        time: OffsetDateTime::from_unix_timestamp(seconds.into())
            .ok()?
            .format(format_description!("[year]-[month]-[day] [hour]:[minute]:[second]"))
            .ok()?,
        // AMT 9 marks the ordinary start of the operating system as critical.
        severity: match severity {
            _ if (sensor, offset) == (15, 2) => "info",
            16.. => "critical",
            8.. => "warning",
            _ => "info",
        },
        text: text.map_or_else(|| format!("Ereignis {sensor}/{offset} ({})", hex(data)), str::to_owned),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_log_records_and_ignores_broken_ones() {
        let mut b = vec![0; 21];
        b[..4].copy_from_slice(&1_767_225_600u32.to_le_bytes());
        b[5] = 99;
        b[9] = 8;
        b[20] = 0xab;
        let e = decode_event(&b).unwrap();
        assert_eq!((e.time.as_str(), e.severity, e.text.as_str()), ("2026-01-01 00:00:00", "warning", "Ereignis 99/0 (00000000000000ab)"));
        assert_eq!(decode_event(&b[..20]), None);
        assert_eq!(decode_event(&[0; 21]), None);
    }
}
