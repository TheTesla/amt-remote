//! IDE redirection: presents image files to the PC as CD and floppy drive, read-only.

use crate::{
    atapi::{self, Bus, Drive, MEDIUM_ERROR, Reply, Sense},
    error::{Code, Error, Result},
    iso::Folder,
    redirection::{self, Channel, skip},
    transport::{Stream, Target},
};
use serde::Serialize;
use std::{
    collections::VecDeque,
    io,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt, ReadHalf, SeekFrom, split},
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::{MissedTickBehavior, interval, timeout},
};
use tokio_util::sync::CancellationToken;

const MAX_CHUNK: u64 = 8192;
/// AMT ends the session after 30 s without traffic, e.g. while nobody reads. Seen on real AMT 9.1.1.
const KEEP_ALIVE: Duration = Duration::from_secs(8);
const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
/// Receive timeout 30 s, no send timeout, heartbeat 20 s, protocol version 1.
const OPEN: [u8; 10] = [0x30, 0x75, 0, 0, 0x20, 0x4e, 1, 0, 0, 0];

/// Which images to attach, and when the PC sees them. The CD may also be a folder.
#[derive(Clone)]
pub struct Images {
    pub cd: Option<PathBuf>,
    pub floppy: Option<PathBuf>,
    pub start: Start,
}

#[derive(Clone, Copy, PartialEq)]
pub enum Start {
    Now,
    NextBoot,
}

enum Source {
    File(File),
    Folder(Folder),
}

struct Image {
    source: Source,
    sectors: u64,
    info: Arc<Medium>,
}

/// What the user interface shows about an image.
pub struct Medium {
    name: String,
    size: u64,
    read: AtomicU64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediumState {
    name: String,
    size: u64,
    bytes_read: u64,
}

#[derive(Serialize)]
pub struct DriveState {
    pub attached: bool,
    pub error: Option<String>,
    pub cd: Option<MediumState>,
    pub floppy: Option<MediumState>,
}

/// A running session. Dropping it ends the session.
pub struct Drives {
    images: Images,
    cd: Option<Arc<Medium>>,
    floppy: Option<Arc<Medium>>,
    error: Arc<Mutex<Option<String>>>,
    stop: CancellationToken,
    task: Option<JoinHandle<()>>,
}

impl Drives {
    pub async fn open(target: &Target, images: Images, bus: Bus) -> Result<Self> {
        let Images { cd, floppy, start } = images.clone();
        if cd.is_none() && floppy.is_none() {
            return Err(Error::new(Code::Image, "Kein Image ausgewählt."));
        }
        let load = async |path: Option<PathBuf>, drive| match path {
            Some(p) => Image::open(&p, drive).await.map(Some),
            None => Ok(None),
        };
        let (cd, floppy) = (load(cd, Drive::Cd).await?, load(floppy, Drive::Floppy).await?);
        let stream = redirection::open(target, Channel::Drives).await?;
        let info = |i: &Option<Image>| i.as_ref().map(|i| i.info.clone());
        let (error, stop) = (Arc::new(Mutex::new(None)), CancellationToken::new());
        let (ready, opened) = oneshot::channel();
        let mut drives = Self { images, cd: info(&cd), floppy: info(&floppy), error: error.clone(), stop: stop.clone(), task: None };
        drives.task = Some(tokio::spawn(async move {
            if let Err(e) = session(stream, [cd, floppy], start, bus, ready, stop).await {
                *error.lock().unwrap() = Some(e.message);
            }
        }));
        match timeout(OPEN_TIMEOUT, opened).await {
            Ok(Ok(())) => Ok(drives),
            Ok(Err(_)) => {
                // the task ended before it was ready
                if let Some(t) = drives.task.take() {
                    t.await.ok();
                }
                let message = drives.error.lock().unwrap().take();
                Err(Error::new(Code::Channel, message.unwrap_or_else(|| "Laufwerke getrennt.".into())))
            }
            Err(_) => Err(Channel::Drives.error(Code::Timeout, "Das Gerät antwortet nicht.")),
        }
    }

    /// Ends the session in order, so that the device is free for the next one.
    pub async fn close(mut self) {
        self.stop.cancel();
        if let Some(t) = self.task.take() {
            timeout(Duration::from_secs(2), t).await.ok();
        }
    }

    fn running(&self) -> bool {
        self.task.as_ref().is_some_and(|t| !t.is_finished())
    }
    pub fn images(&self) -> Images {
        self.images.clone()
    }
    pub fn has(&self, drive: Drive) -> bool {
        self.running()
            && match drive {
                Drive::Cd => &self.cd,
                Drive::Floppy => &self.floppy,
            }
            .is_some()
    }
    pub fn state(&self) -> DriveState {
        if !self.running() {
            return DriveState { attached: false, error: self.error.lock().unwrap().clone(), cd: None, floppy: None };
        }
        let of = |m: &Option<Arc<Medium>>| {
            m.as_ref().map(|m| MediumState { name: m.name.clone(), size: m.size, bytes_read: m.read.load(Ordering::Relaxed) })
        };
        DriveState { attached: true, error: None, cd: of(&self.cd), floppy: of(&self.floppy) }
    }
}

impl Drop for Drives {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl Image {
    async fn open(path: &Path, drive: Drive) -> Result<Self> {
        let shown = path.display();
        let error = |m: String| Error::new(Code::Image, m);
        let failed = |e: io::Error| match e.kind() {
            io::ErrorKind::NotFound => error(format!("„{shown}“ gibt es nicht.")),
            _ => error(format!("„{shown}“ lässt sich nicht öffnen ({e}).")),
        };
        // Checked before opening: opening a pipe or device could block or have side effects.
        let meta = tokio::fs::metadata(path).await.map_err(failed)?;
        if meta.is_dir() && drive == Drive::Cd {
            let folder = Folder::open(path).await?;
            return Ok(Self {
                sectors: folder.size.div_ceil(drive.sector()),
                info: Arc::new(Medium { name: folder.name.clone(), size: folder.size, read: AtomicU64::new(0) }),
                source: Source::Folder(folder),
            });
        }
        if !meta.is_file() {
            return Err(error(format!("„{shown}“ ist keine Datei.")));
        }
        if meta.len() == 0 {
            return Err(error(format!("„{shown}“ ist leer.")));
        }
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        Ok(Self {
            source: Source::File(File::open(path).await.map_err(failed)?),
            sectors: meta.len().div_ceil(drive.sector()),
            info: Arc::new(Medium { name, size: meta.len(), read: AtomicU64::new(0) }),
        })
    }

    /// Reads a block; a last sector that is cut short is filled with zeros.
    async fn read(&mut self, at: u64, size: u64) -> io::Result<Vec<u8>> {
        let mut block = vec![0; size as usize];
        match &mut self.source {
            Source::Folder(f) => f.read(&mut block, at).await?,
            Source::File(f) => {
                f.seek(SeekFrom::Start(at)).await?;
                let mut done = 0;
                while done < block.len() {
                    match f.read(&mut block[done..]).await? {
                        0 => break,
                        n => done += n,
                    }
                }
            }
        }
        self.info.read.fetch_add(size, Ordering::Relaxed);
        Ok(block)
    }
}

enum FromDevice {
    Opened { chunk: u64 },
    Features { accepted: bool },
    Ping,
    Reset,
    Command(Command),
}
struct Command {
    drive: Drive,
    dma: bool,
    cdb: [u8; 12],
}
/// A read in progress, as byte positions.
struct Transfer {
    drive: Drive,
    dma: bool,
    at: u64,
    end: u64,
}

/// Serves the PC until told to stop (Ok) or the device ends the session (Err).
async fn session(
    stream: Stream,
    [cd, floppy]: [Option<Image>; 2],
    start: Start,
    bus: Bus,
    ready: oneshot::Sender<()>,
    stop: CancellationToken,
) -> Result<()> {
    let (reader, out) = split(stream);
    let (events, incoming) = mpsc::unbounded_channel();
    let mut host = Host { out, sequence: 0, cd, floppy, bus, chunk: MAX_CHUNK, ready: Some(ready) };
    let result = tokio::select! {
        () = stop.cancelled() => None,
        end = receive(reader, events) => Some(end),
        end = host.serve(incoming, start) => Some(end),
    };
    match result {
        Some(e) => Err(e),
        None => {
            // Orderly end. A half-written message may precede it, which the device treats as a disconnect.
            timeout(Duration::from_secs(1), async {
                host.send(0x42, 0, &[]).await.ok();
                host.out.shutdown().await.ok();
            })
            .await
            .ok();
            Ok(())
        }
    }
}

struct Host<W> {
    out: W,
    sequence: u32,
    cd: Option<Image>,
    floppy: Option<Image>,
    bus: Bus,
    chunk: u64,
    ready: Option<oneshot::Sender<()>>,
}

impl<W: AsyncWrite + Unpin> Host<W> {
    async fn serve(&mut self, mut events: mpsc::UnboundedReceiver<FromDevice>, start: Start) -> Error {
        let mut queue = VecDeque::new();
        let mut transfer: Option<Transfer> = None;
        let mut tick = interval(KEEP_ALIVE);
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        tick.reset();
        let result: Result<()> = async {
            self.send(0x40, 0, &OPEN).await?;
            loop {
                // Messages come first, so a reset takes effect between two blocks of a long read.
                tokio::select! {
                    biased;
                    Some(event) = events.recv() => match event {
                        FromDevice::Opened { chunk } => {
                            if chunk > 0 { self.chunk = chunk.min(MAX_CHUNK); }
                            let mode = match start { Start::Now => 0x18, Start::NextBoot => 0x08 } | 1;
                            self.send(0x48, 0, &[3, mode, 0, 0, 0]).await?;
                        }
                        FromDevice::Features { accepted: false } => return Err(Channel::Drives.error(Code::Channel, "Das Gerät konnte die Laufwerke nicht einschalten.")),
                        FromDevice::Features { .. } => if let Some(r) = self.ready.take() { r.send(()).ok(); },
                        FromDevice::Ping => self.send(0x45, 0, &[]).await?,
                        FromDevice::Reset => {
                            transfer = None;
                            queue.clear();
                            self.send(0x47, 0, &[]).await?;
                        }
                        FromDevice::Command(c) => queue.push_back(c),
                    },
                    _ = tick.tick() => self.send(0x44, 0, &[]).await?,
                    () = std::future::ready(()), if transfer.is_some() || !queue.is_empty() => {
                        transfer = match transfer.take() {
                            Some(t) => self.advance(t).await?,
                            None => match queue.pop_front() { Some(c) => self.command(c).await?, None => None },
                        };
                    }
                }
            }
        }.await;
        result.err().unwrap_or_else(|| Channel::Drives.error(Code::Connection, "Geschlossen."))
    }

    fn image(&mut self, drive: Drive) -> Option<&mut Image> {
        match drive {
            Drive::Cd => self.cd.as_mut(),
            Drive::Floppy => self.floppy.as_mut(),
        }
    }

    async fn command(&mut self, c: Command) -> Result<Option<Transfer>> {
        let sectors = self.image(c.drive).map_or(0, |i| i.sectors);
        match atapi::answer(c.drive, &c.cdb, sectors, self.bus) {
            Reply::Good => self.status(c.drive, None).await?,
            Reply::Error(e) => self.status(c.drive, Some(e)).await?,
            Reply::Data(d) => self.data(c.drive, c.dma, &d, true).await?,
            Reply::Read { lba, count } => {
                let sector = c.drive.sector();
                return Ok(Some(Transfer { drive: c.drive, dma: c.dma, at: lba * sector, end: (lba + count) * sector }));
            }
        }
        Ok(None)
    }

    /// Sends the next block of a read.
    async fn advance(&mut self, mut t: Transfer) -> Result<Option<Transfer>> {
        let size = self.chunk.min(t.end - t.at);
        let block = match self.image(t.drive) {
            Some(i) => i.read(t.at, size).await,
            None => Err(io::ErrorKind::NotFound.into()),
        };
        let Ok(block) = block else {
            self.status(t.drive, Some(MEDIUM_ERROR)).await?;
            return Ok(None);
        };
        t.at += size;
        let last = t.at >= t.end;
        self.data(t.drive, t.dma, &block, last).await?;
        Ok((!last).then_some(t))
    }

    async fn send(&mut self, kind: u8, flags: u8, body: &[u8]) -> Result<()> {
        let mut m = Vec::with_capacity(8 + body.len());
        m.extend([kind, 0, 0, flags]);
        m.extend(self.sequence.to_le_bytes());
        m.extend(body);
        self.sequence = self.sequence.wrapping_add(1);
        self.out.write_all(&m).await.map_err(|e| Channel::Drives.lost(e))
    }

    /// Ends a command. Registers: mask, error, reason, 3 unused, drive, status; then the sense data.
    async fn status(&mut self, drive: Drive, error: Option<Sense>) -> Result<()> {
        let d = drive.register();
        let registers = match error {
            Some(e) => [0x87, e.key << 4, 3, 0, 0, 0, d, 0x51, e.key, e.code, e.qualifier],
            None => [0xc5, 0, 3, 0, 0, 0, d, 0x50, 0, 0, 0],
        };
        self.send(0x51, 2, &[&[0; 12][..], &registers].concat()).await
    }

    async fn data(&mut self, drive: Drive, dma: bool, data: &[u8], last: bool) -> Result<()> {
        let d = drive.register();
        let [low, high] = (data.len() as u16).to_le_bytes();
        let (mask, count) = if dma { (0xb4, [0, 0]) } else { (0xb5, [low, high]) };
        let end = if last { [0x85, 0, 3, 0, 0, 0, d, 0x50] } else { [0; 8] };
        let head = [0, low, high, 0, mask, 0, 2, 0, count[0], count[1], d, 0x58];
        let flags = if last { 2 } else { 0 } | u8::from(dma);
        self.send(0x54, flags, &[&head[..], &end, &[0; 6], data].concat()).await
    }
}

/// Reads messages until the session ends and returns why.
async fn receive(mut r: ReadHalf<Stream>, events: mpsc::UnboundedSender<FromDevice>) -> Error {
    let result: io::Result<Error> = async {
        let mut expected = 0u32;
        loop {
            let mut head = [0; 8];
            r.read_exact(&mut head).await?;
            if u32::from_le_bytes([head[4], head[5], head[6], head[7]]) != expected {
                return Ok(Channel::Drives.error(Code::Protocol, "Nachrichten in falscher Reihenfolge."));
            }
            expected = expected.wrapping_add(1);
            let event = match head[0] {
                0x41 if head[1] != 0 => {
                    return Ok(Channel::Drives.error(Code::Channel, format_args!("Das Gerät lehnt ab (Status {}).", head[1])));
                }
                0x41 => {
                    let mut b = [0; 22];
                    r.read_exact(&mut b).await?;
                    skip(&mut r, b[21].into()).await?;
                    FromDevice::Opened { chunk: u16::from_le_bytes([b[8], b[9]]).into() }
                }
                0x43 => return Ok(Channel::Drives.error(Code::Connection, "Sitzung vom Gerät beendet.")),
                0x44 => FromDevice::Ping,
                0x45 | 0x4b => continue, // pong, heartbeat
                0x46 => {
                    skip(&mut r, 1).await?;
                    FromDevice::Reset
                }
                0x49 => {
                    let kind = r.read_u8().await?;
                    let value = r.read_u32_le().await?;
                    if kind != 3 {
                        continue;
                    }
                    FromDevice::Features { accepted: value == 1 }
                }
                0x4a => {
                    skip(&mut r, 3).await?;
                    continue;
                } // error notice
                0x50 => {
                    let mut b = [0; 20];
                    r.read_exact(&mut b).await?;
                    let mut cdb = [0; 12];
                    cdb.copy_from_slice(&b[8..]);
                    FromDevice::Command(Command {
                        drive: if b[6] & 0x10 == 0 { Drive::Floppy } else { Drive::Cd },
                        dma: b[1] & 1 != 0,
                        cdb,
                    })
                }
                0x53 => {
                    // write data; writes are refused up front
                    let mut b = [0; 6];
                    r.read_exact(&mut b).await?;
                    skip(&mut r, u16::from_le_bytes([b[1], b[2]]).into()).await?;
                    continue;
                }
                other => return Ok(Channel::Drives.error(Code::Protocol, format_args!("Unerwartete Nachricht (0x{other:x})."))),
            };
            if events.send(event).is_err() {
                return Ok(Channel::Drives.error(Code::Connection, "Geschlossen."));
            }
        }
    }
    .await;
    result.unwrap_or_else(|e| Channel::Drives.lost(e))
}
