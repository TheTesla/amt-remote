//! The list of PCs, kept in a file. Passwords are never written.

use crate::{
    digest::random_hex,
    error::{Code, Error, Result},
};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
};

#[derive(Clone, Serialize, Deserialize)]
pub struct Host {
    pub id: String,
    pub name: String,
    pub address: String,
    pub user: String,
    pub tls: bool,
    /// Confirmed certificate; internal, not part of the list shown.
    #[serde(default)]
    pub fingerprint: Option<String>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct NewHost {
    name: String,
    address: String,
    user: Option<String>,
    tls: bool,
}

pub struct Store {
    file: PathBuf,
    hosts: Vec<Host>,
}

impl Store {
    pub fn open(file: PathBuf) -> std::result::Result<Self, String> {
        let hosts = match std::fs::read(&file) {
            Ok(text) => serde_json::from_slice(&text).map_err(|e| format!("PC-Liste {} ist nicht lesbar: {e}", file.display()))?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(format!("PC-Liste {} ist nicht lesbar: {e}", file.display())),
        };
        Ok(Self { file, hosts })
    }

    pub fn hosts(&self) -> &[Host] {
        &self.hosts
    }
    pub fn get(&self, id: &str) -> Option<&Host> {
        self.hosts.iter().find(|h| h.id == id)
    }

    pub fn add(&mut self, new: NewHost) -> Result<Host> {
        let plausible = |s: &str, max, extra: &str| {
            !s.is_empty() && s.len() <= max && s.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
        };
        if !plausible(&new.address, 253, ".:_-") {
            return Err(Error::new(Code::Input, "Bitte eine IP-Adresse oder einen Rechnernamen angeben."));
        }
        let user = new.user.unwrap_or_else(|| "admin".into());
        if user.is_empty() || user.len() > 32 || !user.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(Error::new(Code::Input, "Der Benutzername ist ungültig."));
        }
        let name = match new.name.trim() {
            "" => new.address.clone(),
            n => n.chars().take(80).collect(),
        };
        let host = Host { id: random_hex(16), name, address: new.address, user, tls: new.tls, fingerprint: None };
        self.hosts.push(host.clone());
        self.save()?;
        Ok(host)
    }

    pub fn trust(&mut self, id: &str, fingerprint: String) -> Result<()> {
        if let Some(h) = self.hosts.iter_mut().find(|h| h.id == id) {
            h.fingerprint = Some(fingerprint);
        }
        self.save()
    }

    pub fn remove(&mut self, id: &str) -> Result<()> {
        self.hosts.retain(|h| h.id != id);
        self.save()
    }

    /// Writes a new file and swaps it in, so a crash never leaves half a list.
    fn save(&self) -> Result<()> {
        let write = || -> io::Result<()> {
            if let Some(dir) = self.file.parent() {
                std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
            }
            let new = self.file.with_extension("tmp");
            let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&new)?;
            f.write_all(&serde_json::to_vec_pretty(&self.hosts)?)?;
            f.sync_all()?;
            std::fs::rename(new, &self.file)
        };
        write().map_err(|e| Error::new(Code::Internal, format!("PC-Liste lässt sich nicht speichern: {e}")))
    }
}
