//! TCP and TLS connections to the device, including the old TLS versions AMT 9 is limited to.

use crate::error::{Code, Error, Result};
use openssl::{
    hash::MessageDigest,
    ssl::{SslConnector, SslMethod, SslOptions, SslVerifyMode, SslVersion},
};
use std::{io, pin::Pin, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
    time::timeout,
};
use tokio_openssl::SslStream;

pub trait Socket: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Socket for T {}
pub type Stream = Box<dyn Socket>;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// SSL_OP_LEGACY_SERVER_CONNECT: old firmware lacks secure renegotiation (RFC 5746).
const LEGACY_SERVER_CONNECT: u64 = 0x4;

/// Everything needed to reach one device.
#[derive(Clone)]
pub struct Target {
    pub host: String,
    pub user: String,
    pub password: String,
    pub tls: bool,
    pub web_port: u16,
    pub redirection_port: u16,
    /// Certificate confirmed earlier, and one the person is confirming right now.
    pub pinned: Option<String>,
    pub accepted: Option<String>,
}

enum Failure {
    Handshake(String),
    Final(Error),
}

impl Target {
    /// Opens a connection. With TLS the certificate is checked before anything is sent.
    pub async fn connect(&self, port: u16) -> Result<Stream> {
        if !self.tls {
            return Ok(Box::new(self.tcp(port).await?));
        }
        // Some firmware drops the connection instead of negotiating down, hence the second try.
        match self.tls(port, SslVersion::TLS1_2).await {
            Err(Failure::Handshake(_)) => match self.tls(port, SslVersion::TLS1).await {
                Err(Failure::Handshake(m)) => {
                    Err(Error::new(Code::Tls, format!("TLS-Verbindung zu {}:{port} fehlgeschlagen: {m}", self.host)))
                }
                Err(Failure::Final(e)) => Err(e),
                Ok(s) => Ok(s),
            },
            Err(Failure::Final(e)) => Err(e),
            Ok(s) => Ok(s),
        }
    }

    async fn tcp(&self, port: u16) -> Result<TcpStream> {
        let at = format!("{}:{port}", self.host);
        let error = |e: io::Error| match e.kind() {
            io::ErrorKind::ConnectionRefused => {
                Error::new(Code::Refused, format!("{at} lehnt die Verbindung ab. Ist AMT aktiviert und stimmt die TLS-Einstellung?"))
            }
            io::ErrorKind::HostUnreachable | io::ErrorKind::NetworkUnreachable => {
                Error::new(Code::Unreachable, format!("{at} ist im Netz nicht erreichbar."))
            }
            io::ErrorKind::TimedOut => self.no_answer(port),
            _ if e.raw_os_error().is_none() => Error::new(Code::NotFound, format!("Der Name „{}“ lässt sich nicht auflösen.", self.host)),
            _ => Error::new(Code::Connection, format!("Verbindung zu {at} fehlgeschlagen: {e}")),
        };
        let stream = timeout(CONNECT_TIMEOUT, TcpStream::connect((self.host.as_str(), port)))
            .await
            .map_err(|_| self.no_answer(port))?
            .map_err(error)?;
        stream.set_nodelay(true).ok();
        Ok(stream)
    }

    fn no_answer(&self, port: u16) -> Error {
        Error::new(Code::Timeout, format!("{}:{port} antwortet nicht.", self.host))
    }

    async fn tls(&self, port: u16, newest: SslVersion) -> std::result::Result<Stream, Failure> {
        let handshake = |e: &dyn std::fmt::Display| Failure::Handshake(e.to_string());
        let tcp = self.tcp(port).await.map_err(Failure::Final)?;
        let ssl = legacy_connector(newest)
            .and_then(|c| c.configure()?.verify_hostname(false).use_server_name_indication(false).into_ssl(""))
            .map_err(|e| handshake(&e))?;
        let mut stream = SslStream::new(ssl, tcp).map_err(|e| handshake(&e))?;
        timeout(CONNECT_TIMEOUT, Pin::new(&mut stream).connect())
            .await
            .map_err(|_| Failure::Final(self.no_answer(port)))?
            .map_err(|e| handshake(&e))?;
        let fingerprint = stream
            .ssl()
            .peer_certificate()
            .and_then(|c| c.digest(MessageDigest::sha256()).ok())
            .map(|d| d.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(":"))
            .ok_or_else(|| handshake(&"kein Zertifikat"))?;
        self.check(fingerprint).map_err(Failure::Final)?;
        Ok(Box::new(stream))
    }

    fn check(&self, fingerprint: String) -> Result<()> {
        let fingerprint = Some(fingerprint);
        if fingerprint == self.pinned || fingerprint == self.accepted {
            return Ok(());
        }
        let (code, message) = if self.pinned.is_some() {
            (
                Code::CertChanged,
                "Das Zertifikat des PCs hat sich geändert. Das kann an einer Neueinrichtung liegen, oder jemand fängt die Verbindung ab.",
            )
        } else {
            (Code::CertUnknown, "Dieser PC ist noch unbekannt. Bitte das Zertifikat bestätigen.")
        };
        Err(Error { fingerprint, ..Error::new(code, message) })
    }
}

/// Accepts the weak algorithms of AMT 9. Trust comes from the pinned certificate, not from a CA.
fn legacy_connector(newest: SslVersion) -> std::result::Result<SslConnector, openssl::error::ErrorStack> {
    let mut b = SslConnector::builder(SslMethod::tls_client())?;
    b.set_verify(SslVerifyMode::NONE);
    b.set_security_level(0);
    b.set_cipher_list("RSA+AES:ECDHE+AES:!aNULL:!MD5:!DSS:@SECLEVEL=0")?;
    b.set_min_proto_version(Some(SslVersion::TLS1))?;
    b.set_max_proto_version(Some(newest))?;
    b.set_options(SslOptions::from_bits_retain(LEGACY_SERVER_CONNECT as _));
    Ok(b.build())
}
