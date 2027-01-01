//! Serial over LAN.

use crate::{
    error::{Code, Error, Result},
    redirection::{Channel, skip},
    transport::Stream,
};
use bytes::Bytes;
use std::{io, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadHalf, split},
    sync::mpsc,
    time::{MissedTickBehavior, interval, timeout},
};

const KEEP_ALIVE: Duration = Duration::from_secs(2);
const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_INPUT: usize = 1000;
/// Buffer size 10000, timeouts 100/0/10000/100 ms, no heartbeat.
const SETTINGS: [u8; 16] = [0x10, 0x27, 100, 0, 0, 0, 0x10, 0x27, 100, 0, 0, 0, 0, 0, 0, 0];
const RAISE_LINES: [u8; 6] = [0, 0, 0x1b, 0, 0, 0];

struct Writer<W> {
    out: W,
    sequence: u32,
}

impl<W: AsyncWrite + Unpin> Writer<W> {
    async fn send(&mut self, kind: u8, body: &[u8]) -> io::Result<()> {
        let mut m = vec![kind, 0, 0, 0];
        m.extend(self.sequence.to_le_bytes());
        m.extend(body);
        self.sequence += 1;
        self.out.write_all(&m).await
    }
}

/// Runs the console until the input side closes (Ok) or the device ends it (Err).
pub async fn run(mut stream: Stream, mut input: mpsc::Receiver<Bytes>, output: mpsc::Sender<Bytes>) -> Result<()> {
    let lost = |e| Channel::Serial.lost(e);
    timeout(OPEN_TIMEOUT, open(&mut stream)).await.map_err(|_| Channel::Serial.error(Code::Timeout, "Das Gerät antwortet nicht."))??;
    let (reader, out) = split(stream);
    // Opening used the numbers 1 and 2.
    let mut writer = Writer { out, sequence: 3 };
    let show = receive(reader, output);
    tokio::pin!(show);
    let mut tick = interval(KEEP_ALIVE);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            end = &mut show => return end,
            _ = tick.tick() => writer.send(0x2b, &[]).await.map_err(lost)?,
            typed = input.recv() => {
                let Some(typed) = typed else { return Ok(()) };
                for part in typed.chunks(MAX_INPUT) {
                    let mut m = (part.len() as u16).to_le_bytes().to_vec();
                    m.extend(part);
                    writer.send(0x28, &m).await.map_err(lost)?;
                }
            }
        }
    }
}

/// Opens the console. The device accepts nothing else, not even a keep-alive, before this is done.
async fn open(stream: &mut Stream) -> Result<()> {
    let lost = |e| Channel::Serial.lost(e);
    let mut writer = Writer { out: &mut *stream, sequence: 1 };
    writer.send(0x20, &SETTINGS).await.map_err(lost)?;
    let mut head = [0; 8];
    writer.out.read_exact(&mut head).await.map_err(lost)?;
    match head {
        [0x21, 0, ..] => skip(&mut writer.out, 15).await.map_err(lost)?,
        [0x21, status, ..] => return Err(Channel::Serial.error(Code::Channel, format_args!("Das Gerät lehnt ab (Status {status})."))),
        [other, ..] => return Err(unexpected(other)),
    }
    writer.send(0x27, &RAISE_LINES).await.map_err(lost)
}

/// Passes output on until nobody wants it any more (Ok) or the session ends (Err).
async fn receive(mut r: ReadHalf<Stream>, output: mpsc::Sender<Bytes>) -> Result<()> {
    let lost = |e| Channel::Serial.lost(e);
    loop {
        let mut head = [0; 8];
        r.read_exact(&mut head).await.map_err(lost)?;
        match head[0] {
            0x29 => skip(&mut r, 2).await.map_err(lost)?, // state of the control lines
            0x2b => {}                                    // keep-alive
            0x2a => {
                let mut data = vec![0; r.read_u16_le().await.map_err(lost)?.into()];
                r.read_exact(&mut data).await.map_err(lost)?;
                if output.send(data.into()).await.is_err() {
                    return Ok(());
                }
            }
            0x23 => return Err(Channel::Serial.error(Code::Connection, "Sitzung vom Gerät beendet.")),
            other => return Err(unexpected(other)),
        }
    }
}

fn unexpected(kind: u8) -> Error {
    Channel::Serial.error(Code::Protocol, format_args!("Unerwartete Nachricht (0x{kind:x})."))
}
