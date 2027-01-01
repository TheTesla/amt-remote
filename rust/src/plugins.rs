//! Start images that can be installed from the page. Each comes from its official site and is checked before use.

use crate::{
    digest::random_hex,
    error::{Code, Error, Result},
};
use bytes::Bytes;
use flate2::read::DeflateDecoder;
use http_body_util::{BodyExt, Empty, Limited};
use hyper::{Request, StatusCode, Uri, client::conn::http1, header};
use hyper_util::rt::TokioIo;
use openssl::{
    hash::{MessageDigest, hash},
    ssl::{SslConnector, SslMethod, SslVersion},
};
use serde::Serialize;
use std::{cmp::Reverse, io::Read, path::PathBuf, pin::Pin, time::Duration};
use tokio::{
    fs,
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    time::timeout,
};
use tokio_openssl::SslStream;

const MAX_DOWNLOAD: usize = 64 << 20;
const MAX_IMAGE: u64 = 256 << 20;

struct Plugin {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    source: &'static str,
}
const PLUGINS: &[Plugin] = &[Plugin {
    id: "memtest86plus",
    name: "Memtest86+",
    description: "Prüft den Arbeitsspeicher. Lädt das aktuelle Image von memtest.org.",
    source: "https://memtest.org/",
}];

#[derive(Serialize)]
pub struct Installed {
    version: String,
    image: PathBuf,
    size: u64,
}
#[derive(Serialize)]
pub struct State {
    id: &'static str,
    name: &'static str,
    description: &'static str,
    installed: Option<Installed>,
}

pub struct Plugins {
    dir: PathBuf,
    source: Option<String>,
}

fn failed(message: impl Into<String>) -> Error {
    Error::new(Code::Plugin, message)
}
fn known(id: &str) -> Result<&'static Plugin> {
    PLUGINS.iter().find(|p| p.id == id).ok_or_else(|| Error::new(Code::Route, "Unbekanntes Plugin."))
}
/// Orders versions by their numbers, so 9.20 is newer than 9.9.
fn order(version: &str) -> Vec<u32> {
    version.split('.').map(|n| n.parse().unwrap_or(0)).collect()
}
fn is_version(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_digit()) && s.chars().all(|c| c.is_ascii_digit() || c == '.')
}

impl Plugins {
    /// `source` replaces the official site.
    pub fn new(dir: PathBuf, source: Option<String>) -> Self {
        Self { dir, source }
    }

    fn file(&self, id: &str, version: &str) -> PathBuf {
        self.dir.join(format!("{id}-{version}.iso"))
    }

    /// Installed versions, newest first. More than one only if the program was interrupted.
    async fn versions(&self, id: &str) -> Vec<String> {
        let mut versions = Vec::new();
        let Ok(mut dir) = fs::read_dir(&self.dir).await else { return versions };
        while let Ok(Some(e)) = dir.next_entry().await {
            let name = e.file_name();
            let version = name.to_str().and_then(|n| n.strip_prefix(id)?.strip_prefix('-')?.strip_suffix(".iso"));
            versions.extend(version.filter(|v| is_version(v)).map(str::to_owned));
        }
        versions.sort_by_key(|v| Reverse(order(v)));
        versions
    }

    async fn state(&self, p: &Plugin) -> Result<State> {
        let installed = match self.versions(p.id).await.into_iter().next() {
            None => None,
            Some(version) => {
                let image = self.file(p.id, &version);
                let size = fs::metadata(&image).await.map_err(|e| failed(format!("Das Image ist nicht lesbar: {e}")))?.len();
                Some(Installed { version, image, size })
            }
        };
        Ok(State { id: p.id, name: p.name, description: p.description, installed })
    }

    pub async fn list(&self) -> Result<Vec<State>> {
        let mut all = Vec::new();
        for p in PLUGINS {
            all.push(self.state(p).await?);
        }
        Ok(all)
    }

    /// Installs the newest version, replacing an older one only once the download is checked.
    pub async fn install(&self, id: &str) -> Result<State> {
        let p = known(id)?;
        let (version, image) = memtest(self.source.as_deref().unwrap_or(p.source)).await?;
        let unsaved = |e| failed(format!("Das Image lässt sich nicht speichern: {e}"));
        fs::DirBuilder::new().recursive(true).mode(0o700).create(&self.dir).await.map_err(unsaved)?;
        let part = self.dir.join(format!("{id}.{}.part", random_hex(8)));
        let saved = async {
            fs::write(&part, image).await?;
            fs::rename(&part, self.file(id, &version)).await
        };
        if let Err(e) = saved.await {
            fs::remove_file(&part).await.ok();
            return Err(unsaved(e));
        }
        self.remove(id, Some(&version)).await?;
        self.state(p).await
    }

    pub async fn uninstall(&self, id: &str) -> Result<State> {
        let p = known(id)?;
        self.remove(id, None).await?;
        self.state(p).await
    }

    async fn remove(&self, id: &str, except: Option<&str>) -> Result<()> {
        for v in self.versions(id).await.iter().filter(|v| Some(v.as_str()) != except) {
            fs::remove_file(self.file(id, v)).await.map_err(|e| failed(format!("Das Image lässt sich nicht löschen: {e}")))?;
        }
        Ok(())
    }
}

/// Finds the newest Memtest86+ and loads its bootable CD image.
async fn memtest(source: &str) -> Result<(String, Vec<u8>)> {
    let source = source.trim_end_matches('/');
    let page = get(&format!("{source}/")).await?;
    let page = String::from_utf8_lossy(&page);
    let version = page
        .split("/download/v")
        .skip(1)
        .filter_map(|rest| {
            let (version, rest) = rest.split_once('/')?;
            (is_version(version) && rest.starts_with(&format!("mt86plus_{version}_x86_64.iso.zip"))).then_some(version)
        })
        .max_by_key(|v| order(v))
        .ok_or_else(|| failed("Auf memtest.org ist kein Image zu finden."))?;
    let folder = format!("{source}/download/v{version}");
    let file = format!("mt86plus_{version}_x86_64.iso.zip");
    let sums = get(&format!("{folder}/sha256sum.txt")).await?;
    let sums = String::from_utf8_lossy(&sums);
    let wanted = sums.lines().find_map(|l| {
        let (sum, name) = l.trim().split_once(char::is_whitespace)?;
        (name.rsplit('/').next()?.trim() == file).then_some(sum)
    });
    let packed = get(&format!("{folder}/{file}")).await?;
    let sum = hash(MessageDigest::sha256(), &packed).map_err(|e| failed(e.to_string()))?;
    let sum: String = sum.iter().map(|b| format!("{b:02x}")).collect();
    if wanted != Some(sum.as_str()) {
        return Err(failed("Die Prüfsumme des Downloads stimmt nicht. Es wurde nichts installiert."));
    }
    let image = unzip(&packed).ok_or_else(|| failed("Das Archiv ist beschädigt."))?;
    Ok((version.to_owned(), image))
}

/// The first file of an archive.
fn unzip(b: &[u8]) -> Option<Vec<u8>> {
    let u16_at = |at: usize| Some(usize::from(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?)));
    let u32_at = |at: usize| usize::try_from(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?)).ok();
    let entry = u32_at(b.windows(4).rposition(|w| w == b"PK\x05\x06")? + 16)?;
    if b.get(entry..entry + 4)? != b"PK\x01\x02" {
        return None;
    }
    let (method, size, local) = (u16_at(entry + 10)?, u32_at(entry + 20)?, u32_at(entry + 42)?);
    let start = local + 30 + u16_at(local + 26)? + u16_at(local + 28)?;
    let data = b.get(start..start + size)?;
    match method {
        0 => Some(data.to_vec()),
        8 => {
            let mut out = Vec::new();
            DeflateDecoder::new(data).take(MAX_IMAGE + 1).read_to_end(&mut out).ok()?;
            (out.len() as u64 <= MAX_IMAGE).then_some(out)
        }
        _ => None,
    }
}

trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

/// Loads a file. Unlike for AMT, only current TLS with a valid certificate is accepted.
async fn get(url: &str) -> Result<Bytes> {
    let uri: Uri = url.parse().map_err(|_| failed(format!("{url} ist keine gültige Adresse.")))?;
    let host = uri.host().unwrap_or_default().to_owned();
    let unreachable = |e: String| failed(format!("{host} ist nicht erreichbar: {e}"));
    let load = async {
        let tls = uri.scheme_str() != Some("http");
        let port = uri.port_u16().unwrap_or(if tls { 443 } else { 80 });
        let tcp = TcpStream::connect((host.as_str(), port)).await.map_err(|e| unreachable(e.to_string()))?;
        let stream: Box<dyn Stream> =
            if tls { Box::new(secure(tcp, &host).await.map_err(|e| unreachable(e.to_string()))?) } else { Box::new(tcp) };
        let (mut sender, connection) = http1::handshake(TokioIo::new(stream)).await.map_err(|e| unreachable(e.to_string()))?;
        tokio::spawn(connection);
        let authority = uri.authority().map_or(host.as_str(), |a| a.as_str());
        let request = Request::get(uri.path())
            .header(header::HOST, authority)
            .header(header::USER_AGENT, "amt-remote")
            .header(header::CONNECTION, "close")
            .body(Empty::<Bytes>::new())
            .map_err(|e| unreachable(e.to_string()))?;
        let response = sender.send_request(request).await.map_err(|e| unreachable(e.to_string()))?;
        if response.status() != StatusCode::OK {
            return Err(failed(format!("{url} lässt sich nicht laden (Status {}).", response.status().as_u16())));
        }
        let body = Limited::new(response.into_body(), MAX_DOWNLOAD).collect().await.map_err(|e| unreachable(e.to_string()))?;
        Ok(body.to_bytes())
    };
    timeout(Duration::from_secs(120), load).await.map_err(|_| unreachable("Zeitüberschreitung".into()))?
}

async fn secure(tcp: TcpStream, host: &str) -> std::result::Result<SslStream<TcpStream>, Box<dyn std::error::Error + Send + Sync>> {
    let mut builder = SslConnector::builder(SslMethod::tls_client())?;
    builder.set_min_proto_version(Some(SslVersion::TLS1_2))?;
    // The OpenSSL inside the static program does not know where this system keeps its certificates.
    let system = openssl_probe::probe();
    if system.cert_file.is_some() || system.cert_dir.is_some() {
        builder.load_verify_locations(system.cert_file.as_deref(), system.cert_dir.as_deref())?;
    }
    let mut stream = SslStream::new(builder.build().configure()?.into_ssl(host)?, tcp)?;
    Pin::new(&mut stream).connect().await?;
    Ok(stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newer_versions_come_later() {
        assert!(order("9.20") > order("9.9"));
        assert!(order("10.0") > order("9.20"));
        assert!(!is_version("9.20/../x") && !is_version("") && is_version("9.20"));
    }

    #[test]
    fn damaged_archives_are_refused() {
        for b in [&b""[..], b"PK\x05\x06", b"PK\x05\x06\0\0\0\0\0\0\0\0\0\0\0\0\xff\xff\xff\xff\0\0"] {
            assert!(unzip(b).is_none());
        }
    }
}
