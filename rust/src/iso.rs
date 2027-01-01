//! Presents a folder as a CD (ISO 9660 with short names, Joliet with long ones). Only the directories are kept in memory;
//! contents are read from the files when the PC asks for them. src/iso.js lays out the same bytes.

use crate::error::{Code, Error, Result};
use std::{
    collections::HashSet,
    fs::{self, File},
    io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};
use time::OffsetDateTime;
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};

const SECTOR: usize = 2048;
const MAX_ENTRIES: usize = 20000;
const MAX_NAME: usize = 103;
const MAX_FILE: u64 = 1 << 32;
const ROOT: usize = 0;

fn fail(message: String) -> Error {
    Error::new(Code::Image, message)
}
fn unreadable(path: &Path) -> impl Fn(io::Error) -> Error {
    move |e| fail(format!("„{}“ lässt sich nicht öffnen ({e}).", path.display()))
}
fn sectors(bytes: u64) -> u64 {
    bytes.div_ceil(SECTOR as u64)
}
fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}
fn wide(s: &str) -> Vec<u8> {
    s.encode_utf16().flat_map(u16::to_be_bytes).collect()
}

struct Entry {
    name: String,
    /// Joliet name.
    long: String,
    /// 8.3 name, without the version.
    short: String,
    path: PathBuf,
    time: i64,
    size: u64,
    start: u64,
    /// Folders only.
    children: Option<Vec<usize>>,
}

/// First name that is still free; `variant(n)` gives the n-th alternative.
fn free(taken: &mut HashSet<String>, name: String, variant: impl Fn(u32) -> String) -> String {
    let mut result = name;
    let mut n = 0;
    while !taken.insert(result.clone()) {
        n += 1;
        result = variant(n);
    }
    result
}
fn split(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot + 1..]),
        _ => (name, ""),
    }
}
fn plain(s: &str) -> String {
    s.chars().map(|c| c.to_ascii_uppercase()).map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect()
}
fn cut(s: &str, n: usize) -> &str {
    &s[..n.min(s.len())] // only for the ASCII text of plain()
}
fn allowed(name: &str) -> String {
    name.chars().map(|c| if "*/:;?\\".contains(c) || c < ' ' { '_' } else { c }).collect()
}

/// Gives the entries of a folder their names and sorts them.
fn name_entries(all: &mut [Entry], list: &mut [usize]) -> Result<()> {
    list.sort_by_cached_key(|&i| units(&all[i].name));
    let mut taken: HashSet<String> = list.iter().map(|&i| &all[i].name).filter(|n| allowed(n) == **n).cloned().collect();
    for &i in list.iter() {
        let name = allowed(&all[i].name);
        let long = if name == all[i].name {
            name
        } else {
            let (stem, ext) = split(&name);
            let dot = if ext.is_empty() { "" } else { "." };
            free(&mut taken, name.clone(), |n| format!("{stem}~{n}{dot}{ext}"))
        };
        if units(&long).len() > MAX_NAME {
            let name = &all[i].name;
            return Err(fail(format!("„{name}“ hat einen zu langen Namen. Auf einer CD sind höchstens {MAX_NAME} Zeichen möglich.")));
        }
        all[i].long = long;
    }
    list.sort_by_cached_key(|&i| units(&all[i].long));
    let mut taken = HashSet::new();
    for &i in list.iter() {
        let (stem, end) = if all[i].children.is_some() {
            (plain(&all[i].long), String::new())
        } else {
            let (stem, ext) = split(&all[i].long);
            (plain(stem), format!(".{}", cut(&plain(ext), 3)))
        };
        all[i].short = free(&mut taken, format!("{}{end}", cut(&stem, 8)), |n| {
            let n = n.to_string();
            format!("{}{n}{end}", cut(&stem, 8 - n.len()))
        });
    }
    Ok(())
}

/// Collects folders and files. Links to folders are left out, because they can lead in circles.
fn scan(all: &mut Vec<Entry>, dir: &Path) -> Result<Vec<usize>> {
    let mut list = Vec::new();
    for found in fs::read_dir(dir).map_err(unreadable(dir))? {
        let found = found.map_err(unreadable(dir))?;
        let path = found.path();
        let link = found.file_type().map_err(unreadable(&path))?.is_symlink();
        let meta = match fs::metadata(&path) {
            Ok(m) => m,
            Err(_) if link => continue,
            Err(e) => return Err(unreadable(&path)(e)),
        };
        if !meta.is_file() && (link || !meta.is_dir()) {
            continue;
        }
        if all.len() > MAX_ENTRIES {
            return Err(fail("Der Ordner enthält zu viele Dateien (mehr als 20.000).".into()));
        }
        let name = found.file_name().to_string_lossy().into_owned();
        if meta.is_file() {
            if meta.len() >= MAX_FILE {
                return Err(fail(format!("„{name}“ ist zu groß. Dateien auf einer CD müssen kleiner als 4 GB sein.")));
            }
            File::open(&path).map_err(unreadable(&path))?;
        }
        let i = all.len();
        let size = if meta.is_file() { meta.len() } else { 0 };
        all.push(Entry { name, long: String::new(), short: String::new(), time: meta.mtime(), size, start: 0, children: None, path });
        if meta.is_dir() {
            let path = all[i].path.clone();
            all[i].children = Some(scan(all, &path)?);
        }
        list.push(i);
    }
    name_entries(all, &mut list)?;
    Ok(list)
}

fn both16(v: u16) -> [u8; 4] {
    let ([a, b], [c, d]) = (v.to_le_bytes(), v.to_be_bytes());
    [a, b, c, d]
}
fn both32(v: u32) -> [u8; 8] {
    let ([a, b, c, d], [e, f, g, h]) = (v.to_le_bytes(), v.to_be_bytes());
    [a, b, c, d, e, f, g, h]
}
fn date(seconds: i64) -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp(seconds.clamp(0, u32::MAX.into())).unwrap_or(OffsetDateTime::UNIX_EPOCH)
}

/// Directory record.
fn record(name: &[u8], start: u32, size: u32, time: i64, folder: bool) -> Vec<u8> {
    let d = date(time);
    let mut r = vec![0, 0];
    r.extend(both32(start));
    r.extend(both32(size));
    r.extend([(d.year() - 1900) as u8, d.month() as u8, d.day(), d.hour(), d.minute(), d.second(), 0, if folder { 2 } else { 0 }, 0, 0]);
    r.extend(both16(1));
    r.push(name.len() as u8);
    r.extend(name);
    if name.len().is_multiple_of(2) {
        r.push(0);
    }
    r[0] = r.len() as u8;
    r
}

/// Position of a folder in one of the two trees.
#[derive(Clone, Copy, Default)]
struct Place {
    parent: usize,
    number: u16,
    start: u32,
    size: u32,
}

/// One of the two directory trees over the same files.
struct Tree {
    joliet: bool,
    /// One level after the other, as the path table wants it.
    folders: Vec<usize>,
    /// For every entry; only used for folders.
    places: Vec<Place>,
    path_size: usize,
}

impl Tree {
    fn new(all: &[Entry], joliet: bool) -> Self {
        let mut t = Self { joliet, folders: vec![ROOT], places: vec![Place::default(); all.len()], path_size: 0 };
        let mut next = 0;
        while let Some(&f) = t.folders.get(next) {
            next += 1;
            t.places[f].number = next as u16;
            for i in t.sorted(all, f) {
                if all[i].children.is_some() {
                    t.places[i].parent = f;
                    t.folders.push(i);
                }
            }
        }
        t.path_size = t.path_table(all, false).len();
        t
    }

    fn sorted(&self, all: &[Entry], f: usize) -> Vec<usize> {
        let mut list = all[f].children.clone().unwrap_or_default();
        if !self.joliet {
            // By stem, then extension; the dot would sort wrongly.
            list.sort_by_cached_key(|&i| all[i].short.replace('.', "\0"));
        }
        list
    }
    fn encode(&self, s: &str) -> Vec<u8> {
        if self.joliet { wide(s) } else { s.as_bytes().to_vec() }
    }
    fn name(&self, e: &Entry) -> Vec<u8> {
        let name = if self.joliet { &e.long } else { &e.short };
        if e.children.is_some() { self.encode(name) } else { self.encode(&format!("{name};1")) }
    }
    fn folder_record(&self, all: &[Entry], name: &[u8], f: usize) -> Vec<u8> {
        let p = self.places[f];
        record(name, p.start, p.size, all[f].time, true)
    }

    /// Contents of a folder; records do not cross sectors.
    fn records(&self, all: &[Entry], f: usize) -> Vec<u8> {
        let mut out = Vec::new();
        let mut add = |r: Vec<u8>| {
            if out.len() % SECTOR + r.len() > SECTOR {
                out.resize(out.len().next_multiple_of(SECTOR), 0);
            }
            out.extend(r);
        };
        add(self.folder_record(all, &[0], f));
        add(self.folder_record(all, &[1], self.places[f].parent));
        for i in self.sorted(all, f) {
            let e = &all[i];
            let name = self.name(e);
            add(match e.children {
                Some(_) => self.folder_record(all, &name, i),
                None => record(&name, e.start as u32, e.size as u32, e.time, false),
            });
        }
        out.resize(out.len().next_multiple_of(SECTOR), 0);
        out
    }

    /// Assigns positions from sector `at` on and returns the next free one.
    fn place(&mut self, all: &[Entry], mut at: u64) -> u64 {
        for f in self.folders.clone() {
            let size = self.records(all, f).len();
            self.places[f].start = at as u32;
            self.places[f].size = size as u32;
            at += sectors(size as u64);
        }
        at
    }

    fn path_table(&self, all: &[Entry], big: bool) -> Vec<u8> {
        let mut out = Vec::new();
        for &f in &self.folders {
            let name = if f == ROOT { vec![0] } else { self.name(&all[f]) };
            let Place { start, parent, .. } = self.places[f];
            let number = self.places[parent].number;
            out.extend([name.len() as u8, 0]);
            if big {
                out.extend(start.to_be_bytes());
                out.extend(number.to_be_bytes());
            } else {
                out.extend(start.to_le_bytes());
                out.extend(number.to_le_bytes());
            }
            out.extend(&name);
            if !name.len().is_multiple_of(2) {
                out.push(0);
            }
        }
        out
    }

    fn descriptor(&self, all: &[Entry], label: &[u8], tables: [u64; 2], sectors: u64) -> Vec<u8> {
        let mut b = vec![0; SECTOR];
        for (at, length) in [(8, 64), (190, 512), (702, 36), (739, 36), (776, 36)] {
            let blank = if self.joliet { [0, b' '] } else { [b' '; 2] };
            b[at..at + length].as_chunks_mut::<2>().0.fill(blank);
        }
        let mut put = |at: usize, d: &[u8]| b[at..at + d.len()].copy_from_slice(d);
        put(0, &[if self.joliet { 2 } else { 1 }]);
        put(1, b"CD001\x01");
        put(40, label);
        put(80, &both32(sectors as u32));
        if self.joliet {
            put(88, b"%/E"); // UCS-2 level 3
        }
        put(120, &both16(1));
        put(124, &both16(1));
        put(128, &both16(SECTOR as u16));
        put(132, &both32(self.path_size as u32));
        put(140, &(tables[0] as u32).to_le_bytes());
        put(148, &(tables[1] as u32).to_be_bytes());
        put(156, &self.folder_record(all, &[0], ROOT));
        let d = date(all[ROOT].time);
        let stamp = format!("{:04}{:02}{:02}{:02}{:02}{:02}00", d.year(), d.month() as u8, d.day(), d.hour(), d.minute(), d.second());
        for at in [813, 830, 864] {
            put(at, stamp.as_bytes());
        }
        put(847, &[b'0'; 16]);
        put(881, &[1]);
        b
    }
}

struct Content {
    at: u64,
    size: u64,
    path: PathBuf,
}

/// A folder opened as CD image.
pub struct Folder {
    pub name: String,
    pub size: u64,
    header: Vec<u8>,
    files: Vec<Content>,
    /// The file read last.
    open: Option<(usize, tokio::fs::File)>,
}

impl Folder {
    pub async fn open(dir: &Path) -> Result<Self> {
        let dir = dir.to_owned();
        tokio::task::spawn_blocking(move || Self::build(&dir)).await.map_err(|e| fail(e.to_string()))?
    }

    fn build(dir: &Path) -> Result<Self> {
        let time = fs::metadata(dir).map_err(unreadable(dir))?.mtime();
        let name = std::path::absolute(dir).ok().and_then(|d| d.file_name().map(|n| n.to_string_lossy().into_owned()));
        let name = name.unwrap_or_else(|| "CD".into());
        let root = Entry {
            name: String::new(),
            long: String::new(),
            short: String::new(),
            path: PathBuf::new(),
            time,
            size: 0,
            start: 0,
            children: None,
        };
        let mut all = vec![root];
        all[ROOT].children = Some(scan(&mut all, dir)?);
        let mut trees = [Tree::new(&all, false), Tree::new(&all, true)];

        let mut next = 19; // after 16 unused sectors and three descriptors
        let mut reserve = |bytes: usize| {
            let at = next;
            next += sectors(bytes as u64);
            at
        };
        let tables = [&trees[0], &trees[1]].map(|t| [reserve(t.path_size), reserve(t.path_size)]);
        for t in &mut trees {
            next = t.place(&all, next);
        }
        let head = next as usize * SECTOR;
        let mut files = Vec::new();
        for &f in &trees[1].folders {
            for i in trees[1].sorted(&all, f) {
                let e = &mut all[i];
                if e.children.is_none() && e.size > 0 {
                    e.start = next;
                    files.push(Content { at: next * SECTOR as u64, size: e.size, path: std::mem::take(&mut e.path) });
                    next += sectors(e.size);
                }
            }
        }
        if next > u32::MAX.into() {
            return Err(fail(format!("„{name}“ ist zu groß für eine CD.")));
        }

        let mut header = vec![0; head];
        let mut put = |sector: u64, d: &[u8]| header[sector as usize * SECTOR..][..d.len()].copy_from_slice(d);
        let labels = [plain(&name).into_bytes().into_iter().take(32).collect(), wide(&name).into_iter().take(32).collect::<Vec<u8>>()];
        for (i, t) in trees.iter().enumerate() {
            put(16 + i as u64, &t.descriptor(&all, &labels[i], tables[i], next));
            put(tables[i][0], &t.path_table(&all, false));
            put(tables[i][1], &t.path_table(&all, true));
            for &f in &t.folders {
                put(t.places[f].start.into(), &t.records(&all, f));
            }
        }
        put(18, b"\xffCD001\x01");
        Ok(Self { name, size: next * SECTOR as u64, header, files, open: None })
    }

    /// Fills `block` from position `at`. A file that became shorter meanwhile is an error.
    pub async fn read(&mut self, block: &mut [u8], at: u64) -> io::Result<()> {
        block.fill(0);
        let end = at + block.len() as u64;
        if let Some(rest) = self.header.get(at as usize..) {
            let n = rest.len().min(block.len());
            block[..n].copy_from_slice(&rest[..n]);
        }
        let first = self.files.partition_point(|f| f.at <= at).saturating_sub(1);
        for i in first..self.files.len() {
            let f = &self.files[i];
            if f.at >= end {
                break;
            }
            let (from, to) = (at.max(f.at), end.min(f.at + f.size));
            if from < to {
                let offset = from - f.at;
                self.read_file(i, &mut block[(from - at) as usize..(to - at) as usize], offset).await?;
            }
        }
        Ok(())
    }

    async fn read_file(&mut self, i: usize, part: &mut [u8], offset: u64) -> io::Result<()> {
        if self.open.as_ref().is_none_or(|(n, _)| *n != i) {
            self.open = Some((i, tokio::fs::File::open(&self.files[i].path).await?));
        }
        if let Some((_, file)) = &mut self.open {
            file.seek(SeekFrom::Start(offset)).await?;
            file.read_exact(part).await?;
        }
        Ok(())
    }
}
