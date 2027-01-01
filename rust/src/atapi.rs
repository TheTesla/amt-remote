//! Answers ATAPI commands for the two virtual drives. Pure logic without I/O.
//! Mode pages follow MeshCommander (Apache-2.0, Ylian Saint-Hilaire), whose values real firmware accepts.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Drive {
    Cd,
    Floppy,
}

impl Drive {
    /// Value of the drive-select register.
    pub fn register(self) -> u8 {
        match self {
            Self::Cd => 0xb0,
            Self::Floppy => 0xa0,
        }
    }
    pub fn sector(self) -> u64 {
        match self {
            Self::Cd => 2048,
            Self::Floppy => 512,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sense {
    pub key: u8,
    pub code: u8,
    pub qualifier: u8,
}

const fn sense(key: u8, code: u8) -> Sense {
    Sense { key, code, qualifier: 0 }
}
pub const MEDIUM_ERROR: Sense = sense(0x03, 0x11);
const NO_MEDIUM: Sense = sense(0x02, 0x3a);
const BAD_COMMAND: Sense = sense(0x05, 0x20);
const OUT_OF_RANGE: Sense = sense(0x05, 0x21);
const BAD_FIELD: Sense = sense(0x05, 0x24);
const WRITE_PROTECTED: Sense = sense(0x07, 0x27);

#[derive(Debug, PartialEq, Eq)]
pub enum Reply {
    Good,
    Error(Sense),
    Data(Vec<u8>),
    Read { lba: u64, count: u64 },
}

const ERROR_PAGE_CD: &[u8] = &[0x01, 0x06, 0x00, 0xff, 0, 0, 0, 0];
const CAPABILITIES_CD: &[u8] = &[0x2a, 0x18, 0, 0, 0, 0, 0x20, 0, 0, 0, 0, 0, 0, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const ERROR_PAGE_FLOPPY: &[u8] = &[0x01, 0x0a, 0x00, 0x01, 0, 0, 0, 0, 0x02, 0, 0, 0];
const FORMAT_PAGE: &[u8] = &[0x03, 0x16, 0x00, 0xa0, 0, 0, 0, 0, 0, 0x12, 0x02, 0, 0, 0, 0, 0, 0, 0, 0xa0, 0, 0, 0];
const GEOMETRY_1440: &[u8] =
    &[0x05, 0x1e, 0x04, 0xb0, 0x02, 0x12, 0x02, 0, 0, 0x50, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x28, 0, 0, 0, 0, 0, 0, 0, 0x02, 0xd0, 0, 0];
const GEOMETRY_LS120: &[u8] =
    &[0x05, 0x1e, 0x10, 0xa9, 0x08, 0x20, 0x02, 0, 0x03, 0xc3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x28, 0, 0, 0, 0, 0, 0, 0, 0x02, 0xd0, 0, 0];
const CACHE_PAGE: &[u8] = &[0x08, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const MEDIA_PAGE: &[u8] = &[0x0b, 0x06, 0, 0, 0, 0x11, 0x24, 0x31];

/// Features for GET CONFIGURATION: number, flags (persistent/current), payload.
const FEATURES: &[(u16, u8, &[u8])] = &[
    (0x000, 0x03, &[0x00, 0x08, 0x01, 0x00]),       // profile list: CD-ROM, current
    (0x001, 0x03, &[0, 0, 0, 0x02]),                // core, ATAPI
    (0x002, 0x03, &[0, 0, 0, 0]),                   // morphing
    (0x003, 0x03, &[0x29, 0, 0, 0x02]),             // removable medium, tray
    (0x010, 0x01, &[0, 0, 0x08, 0, 0, 0x01, 0, 0]), // random readable, 2048 bytes
    (0x01e, 0x03, &[]),                             // CD read
    (0x100, 0x03, &[]),                             // power management
    (0x105, 0x03, &[]),                             // timeout
];

/// How the PC sees the drives: over IDE up to AMT 10, over USB from AMT 11 on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Bus {
    Ide,
    Usb,
}

/// `sectors` is the size of the medium, 0 when the drive is empty.
///
/// Over USB, an error in place of requested data makes the PC reset the drive over and over, so such requests
/// get an answer (finding of OpenLAMT, Apache-2.0).
pub fn answer(drive: Drive, cdb: &[u8; 12], sectors: u64, bus: Bus) -> Reply {
    let be16 = |i: usize| u16::from_be_bytes([cdb[i], cdb[i + 1]]);
    let be32 = |i: usize| u32::from_be_bytes([cdb[i], cdb[i + 1], cdb[i + 2], cdb[i + 3]]);
    let limit = usize::from(be16(7));
    let limited = |mut d: Vec<u8>, n: usize| {
        d.truncate(n);
        if n == 0 { Reply::Good } else { Reply::Data(d) }
    };
    let read = |lba: u64, count: u64| match count {
        _ if lba + count > sectors => Reply::Error(OUT_OF_RANGE),
        0 => Reply::Good,
        _ => Reply::Read { lba, count },
    };
    let is_cd = drive == Drive::Cd;
    let sector = drive.sector() as u32;
    // For requests the drive cannot fulfil.
    let refused = |e| if bus == Bus::Usb { Reply::Good } else { Reply::Error(e) };

    match cdb[0] {
        0x1b => return Reply::Good, // start/stop
        0x4a if cdb[1] & 1 == 0 => return refused(BAD_FIELD),
        0x4a if cdb[4] & 0x10 == 0 => return limited(vec![0, 2, 0x80, 0x10], limit),
        0x4a => return limited(vec![0, 6, 0x04, 0x10, 0, if sectors > 0 { 2 } else { 0 }, 0, 0], limit), // medium status, no change
        _ if sectors > 0 => {}
        _ if bus == Bus::Ide => return Reply::Error(NO_MEDIUM),
        0x00 | 0x08 | 0x28 | 0xa8 | 0x1a | 0x43 | 0x51 | 0x52 => return Reply::Good,
        0x25 => return Reply::Data([[0; 4], sector.to_be_bytes()].concat()),
        0x23 => return limited([[0, 0, 0, 8], [0; 4], (0x0300_0000 | sector).to_be_bytes()].concat(), limit), // no medium
        _ => {}
    }
    let last = u32::try_from(sectors.saturating_sub(1)).unwrap_or(u32::MAX);
    let total = last.saturating_add(1);

    match cdb[0] {
        0x00 | 0x1e => Reply::Good, // test unit ready, allow removal
        0x08 => read((be32(0) & 0x1f_ffff).into(), if cdb[4] == 0 { 256 } else { cdb[4].into() }),
        0x28 => read(be32(2).into(), be16(7).into()),
        0xa8 => read(be32(2).into(), be32(6).into()),
        0x0a | 0x2a | 0x2e | 0xaa => Reply::Error(WRITE_PROTECTED),
        0x25 => Reply::Data([last.to_be_bytes(), sector.to_be_bytes()].concat()),
        0x1a if cdb[2] == 0x3f && cdb[3] == 0 => limited(vec![0, if is_cd { 0x05 } else { 0 }, 0x80, 0], cdb[4].into()),
        0x1a => refused(BAD_FIELD),
        0x5a => match mode_page(drive, cdb[2] & 0x3f, sectors) {
            Some((medium, page)) => {
                let mut d = vec![0, page.len() as u8 + 6, medium, 0x80, 0, 0, 0, 0];
                d.extend(page);
                limited(d, limit)
            }
            None => Reply::Error(BAD_FIELD),
        },
        0x23 => {
            let mut d = vec![0, 0, 0, 8];
            d.extend(total.to_be_bytes());
            d.extend((0x0200_0000 | sector).to_be_bytes()); // formatted medium
            limited(d, limit)
        }
        0x43 if is_cd => {
            let address = |lba: u32| if cdb[1] & 2 == 0 { lba.to_be_bytes() } else { minutes(lba) };
            let format = if cdb[2] & 0x0f == 0 { cdb[9] >> 6 } else { cdb[2] & 0x0f };
            let mut d = vec![0, 10, 1, 1, 0, 0x14, 1, 0];
            d.extend(address(0));
            match format {
                0 => {
                    d[1] = 18;
                    d.extend([0, 0x14, 0xaa, 0]);
                    d.extend(address(total));
                    limited(d, limit)
                }
                1 => limited(d, limit),
                _ => Reply::Error(BAD_FIELD),
            }
        }
        0x46 if is_cd => {
            let (first, only) = (be16(2), cdb[1] & 3 == 2);
            let list: Vec<u8> = FEATURES
                .iter()
                .filter(|(n, ..)| if only { *n == first } else { *n >= first })
                .flat_map(|(n, flags, payload)| [&n.to_be_bytes()[..], &[*flags, payload.len() as u8], payload].concat())
                .collect();
            let mut d = (list.len() as u32 + 4).to_be_bytes().to_vec();
            d.extend([0, 0, 0, 0x08]);
            d.extend(list);
            limited(d, limit)
        }
        0x43 | 0x46 => refused(BAD_COMMAND),
        0x51 if is_cd && bus == Bus::Usb => {
            let mut d = vec![0, 0x20, 0x0e, 1, 1, 1, 1]; // finished disc with one session and one track
            d.resize(34, 0);
            limited(d, limit)
        }
        0x52 if is_cd && bus == Bus::Usb => {
            let mut d = vec![0, 0x22, 1, 1, 0, 0x04, 0x01]; // the only track: number, session, data, size, last address
            d.resize(24, 0);
            d.extend(total.to_be_bytes());
            d.extend(last.to_be_bytes());
            d.resize(36, 0);
            limited(d, limit)
        }
        0xac => Reply::Data(vec![0, 0, 0, 4, 0x02, 0, 0, 0]), // performance
        _ => Reply::Error(BAD_COMMAND),
    }
}

/// Medium type and page contents; page 0x3f means all.
fn mode_page(drive: Drive, page: u8, sectors: u64) -> Option<(u8, Vec<u8>)> {
    if drive == Drive::Cd {
        let d = match page {
            0x01 => ERROR_PAGE_CD.to_vec(),
            0x2a => CAPABILITIES_CD.to_vec(),
            0x3f => [ERROR_PAGE_CD, CAPABILITIES_CD].concat(),
            0x1a | 0x1d => [&[page, 0x0a][..], &[0; 10]].concat(),
            _ => return None,
        };
        return Some((0x01, d));
    }
    let (medium, geometry) = if sectors <= 2880 { (0x24, GEOMETRY_1440) } else { (0x31, GEOMETRY_LS120) };
    let d = match page {
        0x01 => ERROR_PAGE_FLOPPY.to_vec(),
        0x03 => FORMAT_PAGE.to_vec(),
        0x05 => geometry.to_vec(),
        0x08 => CACHE_PAGE.to_vec(),
        0x0b => MEDIA_PAGE.to_vec(),
        0x3f => [ERROR_PAGE_FLOPPY, FORMAT_PAGE, geometry, CACHE_PAGE, MEDIA_PAGE].concat(),
        _ => return None,
    };
    Some((medium, d))
}

/// Address as minute, second, frame.
fn minutes(lba: u32) -> [u8; 4] {
    let f = lba.saturating_add(150);
    [0, (f / 4500).min(255) as u8, (f / 75 % 60) as u8, (f % 75) as u8]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cdb(start: &[u8]) -> [u8; 12] {
        let mut c = [0; 12];
        c[..start.len()].copy_from_slice(start);
        c
    }

    #[test]
    fn empty_drive_has_no_medium() {
        assert_eq!(answer(Drive::Cd, &cdb(&[0]), 0, Bus::Ide), Reply::Error(NO_MEDIUM));
    }

    #[test]
    fn reads_up_to_the_last_sector_only() {
        assert_eq!(answer(Drive::Cd, &cdb(&[0x28, 0, 0, 0, 0, 8, 0, 0, 2]), 10, Bus::Ide), Reply::Read { lba: 8, count: 2 });
        assert_eq!(answer(Drive::Cd, &cdb(&[0x28, 0, 0, 0, 0, 9, 0, 0, 2]), 10, Bus::Ide), Reply::Error(OUT_OF_RANGE));
        assert_eq!(
            answer(Drive::Cd, &cdb(&[0xa8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), 10, Bus::Ide),
            Reply::Error(OUT_OF_RANGE)
        );
    }

    #[test]
    fn short_read_command_ignores_the_upper_bits() {
        assert_eq!(answer(Drive::Floppy, &cdb(&[0x08, 0xe0, 0, 3, 0]), 2880, Bus::Ide), Reply::Read { lba: 3, count: 256 });
    }

    #[test]
    fn every_command_gets_an_answer_without_panicking() {
        for drive in [Drive::Cd, Drive::Floppy] {
            for op in 0..=255 {
                for fill in [0, 1, 0x3f, 0xff] {
                    let mut c = [fill; 12];
                    c[0] = op;
                    for sectors in [0, 1, 2880, u64::from(u32::MAX) + 9] {
                        let _ = answer(drive, &c, sectors, Bus::Ide);
                        let _ = answer(drive, &c, sectors, Bus::Usb);
                    }
                }
            }
        }
    }
}
