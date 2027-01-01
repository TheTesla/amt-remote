//! Opens a channel on the redirection port (16994/16995) and logs in.

use crate::{
    digest::{md5_hex, random_hex},
    error::{Code, Error, Result},
    transport::{Stream, Target},
};
use std::{io, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};

const URI: &str = "/RedirectionService";
const DIGEST: u8 = 4;
const TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, PartialEq)]
pub enum Channel {
    Serial,
    Screen,
    Drives,
}

impl Channel {
    pub fn label(self) -> &'static str {
        match self {
            Self::Serial => "Serielle Konsole",
            Self::Screen => "Bildschirm (KVM)",
            Self::Drives => "Laufwerke (IDE-R)",
        }
    }
    fn hello(self) -> [u8; 8] {
        match self {
            Self::Serial => *b"\x10\0\0\0SOL ",
            Self::Screen => *b"\x10\x01\0\0KVMR",
            Self::Drives => *b"\x10\0\0\0IDER",
        }
    }
    pub fn error(self, code: Code, message: impl std::fmt::Display) -> Error {
        Error::new(code, format!("{}: {message}", self.label()))
    }
    /// Turns a lost connection into a message for the person.
    pub fn lost(self, e: io::Error) -> Error {
        match e.kind() {
            io::ErrorKind::UnexpectedEof => self.error(Code::Connection, "Das Gerät hat die Verbindung beendet."),
            _ => self.error(Code::Connection, format_args!("Verbindung abgebrochen ({e}).")),
        }
    }
}

/// Resolves once the channel is ready for its own protocol. Nothing beyond the login is read.
pub async fn open(target: &Target, channel: Channel) -> Result<Stream> {
    let mut stream = target.connect(target.redirection_port).await?;
    timeout(TIMEOUT, login(&mut stream, target, channel))
        .await
        .map_err(|_| channel.error(Code::Timeout, "Das Gerät antwortet nicht."))??;
    Ok(stream)
}

async fn login(s: &mut Stream, target: &Target, channel: Channel) -> Result<()> {
    let lost = |e| channel.lost(e);
    let protocol = || channel.error(Code::Protocol, "Unerwartete Antwort bei der Anmeldung.");
    let wrong = || channel.error(Code::Auth, "Benutzername oder Passwort ist falsch.");

    s.write_all(&channel.hello()).await.map_err(lost)?;
    let mut head = [0; 2];
    s.read_exact(&mut head).await.map_err(lost)?;
    match head {
        [0x11, 0] => {}
        [0x11, 2] => return Err(channel.error(Code::ChannelBusy, "Wird gerade von einer anderen Sitzung benutzt.")),
        [0x11, 1 | 3] => return Err(channel.error(Code::ChannelDisabled, "Ist auf dem PC ausgeschaltet oder wird nicht unterstützt.")),
        [0x11, status] => return Err(channel.error(Code::Channel, format_args!("Das Gerät lehnt ab (Status {status})."))),
        _ => return Err(protocol()),
    }
    let mut rest = [0; 11];
    s.read_exact(&mut rest).await.map_err(lost)?;
    skip(s, rest[10].into()).await.map_err(lost)?;

    // Which methods are offered?
    s.write_all(&message(0, &[])).await.map_err(lost)?;
    let (_, method, offered) = reply(s, channel).await?;
    if method != 0 {
        return Err(protocol());
    }
    if !offered.contains(&DIGEST) {
        return Err(channel.error(Code::Auth, "Keine unterstützte Anmeldung."));
    }

    // Ask for a challenge, then answer it once.
    s.write_all(&message(DIGEST, &strings(&[&target.user, "", "", URI, "", "", "", ""]))).await.map_err(lost)?;
    let (status, method, challenge) = reply(s, channel).await?;
    if (status, method) != (1, DIGEST) {
        return Err(protocol());
    }
    let [realm, nonce, qop] = split(&challenge).ok_or_else(protocol)?;
    let (cnonce, count) = (random_hex(16), "00000002");
    let secret = md5_hex(&format!("{}:{realm}:{}", target.user, target.password));
    let digest = md5_hex(&format!("{secret}:{nonce}:{count}:{cnonce}:{qop}:{}", md5_hex(&format!("POST:{URI}"))));
    s.write_all(&message(DIGEST, &strings(&[&target.user, &realm, &nonce, URI, &cnonce, count, &digest, &qop]))).await.map_err(lost)?;
    if reply(s, channel).await?.0 != 0 {
        return Err(wrong());
    }

    if channel == Channel::Screen {
        s.write_all(&[0x40, 0, 0, 0, 0, 0, 0, 0]).await.map_err(lost)?;
        let mut opened = [0; 8];
        s.read_exact(&mut opened).await.map_err(lost)?;
        if opened[0] != 0x41 {
            return Err(protocol());
        }
    }
    Ok(())
}

fn message(method: u8, body: &[u8]) -> Vec<u8> {
    let mut m = vec![0x13, 0, 0, 0, method];
    m.extend((body.len() as u32).to_le_bytes());
    m.extend(body);
    m
}

/// Each string is preceded by its length in one byte.
fn strings(parts: &[&str]) -> Vec<u8> {
    parts.iter().flat_map(|p| std::iter::once(p.len() as u8).chain(p.bytes())).collect()
}

fn split(mut data: &[u8]) -> Option<[String; 3]> {
    let mut next = || {
        let (&n, rest) = data.split_first()?;
        let (s, rest) = rest.split_at_checked(n.into())?;
        data = rest;
        Some(String::from_utf8_lossy(s).into_owned())
    };
    Some([next()?, next()?, next()?])
}

/// Login reply: status, method, data.
async fn reply(s: &mut Stream, channel: Channel) -> Result<(u8, u8, Vec<u8>)> {
    let mut head = [0; 9];
    s.read_exact(&mut head).await.map_err(|e| channel.lost(e))?;
    let size = u32::from_le_bytes([head[5], head[6], head[7], head[8]]);
    if head[0] != 0x14 || size > 4096 {
        return Err(channel.error(Code::Protocol, "Unerwartete Antwort bei der Anmeldung."));
    }
    let mut data = vec![0; size as usize];
    s.read_exact(&mut data).await.map_err(|e| channel.lost(e))?;
    Ok((head[1], head[4], data))
}

pub async fn skip(s: &mut (impl AsyncReadExt + Unpin), n: usize) -> io::Result<()> {
    s.read_exact(&mut vec![0; n]).await.map(drop)
}
