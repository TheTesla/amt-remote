//! Remote control for PCs with Intel AMT: screen, serial console, drives and power, operated in the browser.

mod atapi;
mod device;
mod digest;
mod drives;
mod error;
mod files;
mod iso;
mod plugins;
mod redirection;
mod serial;
mod server;
mod store;
mod transport;
mod wsman;

use std::{
    env,
    io::ErrorKind::AddrInUse,
    os::unix::process::CommandExt,
    path::PathBuf,
    process::{Command, ExitCode, Stdio},
};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
};
use tokio_util::sync::CancellationToken;

const HELP: &str = "Aufruf: amt-remote [Optionen]
Startet die Fernsteuerung. Der angezeigte Link öffnet sie im Browser.

  --open                      Öffnet den Browser selbst und weicht auf einen freien Port aus
  --port PORT                 Port für den Browser (Standard 3650)
  --list DATEI                Datei mit der PC-Liste (Standard ~/.config/intlremote/hosts.json)
  --device-ports WEB,KANAL    AMT-Ports, falls sie umgeleitet sind (Standard 16992,16994, mit TLS 16993,16995)
  --plugin-source URL         Andere Quelle für die Plugin-Downloads (für Tests und Spiegelserver)";

struct Options {
    open: bool,
    port: u16,
    list: PathBuf,
    device_ports: Option<(u16, u16)>,
    plugin_source: Option<String>,
}

fn options() -> Result<Option<Options>, String> {
    let config =
        env::var_os("XDG_CONFIG_HOME").filter(|d| !d.is_empty()).map(PathBuf::from).or_else(|| Some(env::home_dir()?.join(".config")));
    let mut o = Options {
        open: false,
        port: 3650,
        list: config.unwrap_or_default().join("intlremote/hosts.json"),
        device_ports: None,
        plugin_source: None,
    };
    let mut args = env::args().skip(1);
    while let Some(a) = args.next() {
        if a == "--help" || a == "-h" {
            return Ok(None);
        }
        if a == "--open" {
            o.open = true;
            continue;
        }
        let value = args.next().ok_or_else(|| format!("{a}: Unbekannte Option oder fehlender Wert. Hilfe: --help"))?;
        let invalid = || format!("{a}: „{value}“ ist ungültig.");
        match a.as_str() {
            "--port" => o.port = value.parse().map_err(|_| invalid())?,
            "--list" => o.list = value.into(),
            "--plugin-source" => o.plugin_source = Some(value),
            "--device-ports" => {
                o.device_ports =
                    Some(value.split_once(',').and_then(|(w, c)| Some((w.parse().ok()?, c.parse().ok()?))).ok_or_else(invalid)?)
            }
            _ => return Err(format!("{a}: Unbekannte Option. Hilfe: --help")),
        }
    }
    Ok(Some(o))
}

async fn start(o: Options) -> Result<(), String> {
    let plugins = plugins::Plugins::new(o.list.with_file_name("plugins"), o.plugin_source);
    let store = store::Store::open(o.list)?;
    let listener = match TcpListener::bind(("127.0.0.1", o.port)).await {
        Err(e) if o.open && e.kind() == AddrInUse => TcpListener::bind(("127.0.0.1", 0)).await,
        r => r,
    };
    let listener = listener.map_err(|e| match e.kind() {
        AddrInUse => format!("Port {} ist belegt. Mit --port einen anderen wählen.", o.port),
        _ => format!("Port {} lässt sich nicht öffnen: {e}", o.port),
    })?;
    let stop = CancellationToken::new();
    let mut terminate = signal(SignalKind::terminate()).map_err(|e| e.to_string())?;
    tokio::spawn({
        let stop = stop.clone();
        async move {
            tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = terminate.recv() => {} }
            stop.cancel();
        }
    });
    server::run(listener, store, plugins, o.device_ports, stop, |url, once| {
        println!("AMT-Fernsteuerung läuft. Im Browser öffnen:\n\n  {url}\n\nBeenden mit Strg+C.");
        if o.open {
            open_browser(once);
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// The browser gets its own process group, so Ctrl+C here does not end it too.
fn open_browser(url: &str) {
    match Command::new("xdg-open").arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0).spawn() {
        Ok(mut child) => drop(std::thread::spawn(move || child.wait())),
        Err(e) => eprintln!("Der Browser lässt sich nicht öffnen ({e}). Bitte den Link oben verwenden."),
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let result = match options() {
        Ok(None) => {
            println!("{HELP}");
            Ok(())
        }
        Ok(Some(o)) => start(o).await,
        Err(e) => Err(e),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}
