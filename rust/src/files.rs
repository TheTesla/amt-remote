//! Folder listing for the image picker: folders and image files only.

use crate::error::{Code, Error, Result};
use serde::Serialize;
use std::path::{Path, PathBuf};

const IMAGES: [&str; 5] = ["iso", "img", "ima", "flp", "vfd"];

#[derive(Serialize)]
pub struct Entry {
    name: String,
    path: PathBuf,
    folder: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
}
#[derive(Serialize)]
pub struct Listing {
    dir: PathBuf,
    parent: Option<PathBuf>,
    entries: Vec<Entry>,
}

pub async fn list(dir: Option<PathBuf>) -> Result<Listing> {
    let dir = dir.filter(|d| !d.as_os_str().is_empty()).or_else(std::env::home_dir).unwrap_or_else(|| "/".into());
    let failed = |d: &Path| Error::new(Code::Input, format!("Der Ordner „{}“ lässt sich nicht öffnen.", d.display()));
    let dir = std::path::absolute(&dir).map_err(|_| failed(&dir))?;
    let mut found = tokio::fs::read_dir(&dir).await.map_err(|_| failed(&dir))?;
    let mut entries = Vec::new();
    while let Ok(Some(e)) = found.next_entry().await {
        // Names that are not UTF-8 cannot travel through the page and back.
        let (Ok(name), path) = (e.file_name().into_string(), e.path()) else { continue };
        if name.starts_with('.') {
            continue;
        }
        let Ok(meta) = tokio::fs::metadata(&path).await else { continue };
        let image = path.extension().and_then(|x| x.to_str()).is_some_and(|x| IMAGES.iter().any(|i| x.eq_ignore_ascii_case(i)));
        if meta.is_dir() {
            entries.push(Entry { name, path, folder: true, size: None });
        } else if meta.is_file() && image {
            entries.push(Entry { name, path, folder: false, size: Some(meta.len()) });
        }
    }
    entries.sort_by_key(|e| (!e.folder, e.name.to_lowercase()));
    Ok(Listing { parent: dir.parent().map(Path::to_owned), dir, entries })
}
