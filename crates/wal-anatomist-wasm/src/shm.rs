//! SQLite 3 WAL-index (`-shm`) dual header and checkpoint info decoder (`[0..136)`).

use crate::error::{read_u16_le, read_u32_be, read_u32_le, ByteSpan, DecodeError};
use crate::wal::wal_checksum_bytes;
use serde::{Deserialize, Serialize};

/// Minimum length of the `-shm` WAL-index control block (`48 + 48 + 40 = 136` bytes).
pub const SHM_HEADER_TOTAL_LEN: usize = 136;
/// Sentinel value in `aReadMark[1..5]` indicating an unused reader mark slot.
pub const READMARK_NOT_USED: u32 = 0xffff_ffff;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalIndexHeader {
    pub version: u32,
    pub unused: u32,
    pub i_change: u32,
    pub is_init: u8,
    pub big_endian_checksum: bool,
    pub page_size: u32,
    pub mx_frame: u32,
    pub n_page: u32,
    pub frame_checksum: (u32, u32),
    pub salt_1: u32,
    pub salt_2: u32,
    pub stored_checksum: (u32, u32),
    pub expected_checksum: (u32, u32),
    pub checksum_valid: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalCkptInfo {
    pub n_backfill: u32,
    pub read_marks: [u32; 5],
    pub locks: [u8; 8],
    pub n_backfill_attempted: u32,
    pub not_used_0: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShmDecoded {
    pub file_len: usize,
    pub header_0: WalIndexHeader,
    pub header_1: WalIndexHeader,
    pub headers_match: bool,
    pub ckpt_info: WalCkptInfo,
    pub spans: Vec<ByteSpan>,
}

fn decode_wal_index_hdr(slice: &[u8]) -> Result<WalIndexHeader, DecodeError> {
    if slice.len() < 48 {
        return Err(DecodeError::Truncated {
            expected: 48,
            actual: slice.len(),
        });
    }
    let version = read_u32_le(slice, 0)?;
    let unused = read_u32_le(slice, 4)?;
    let i_change = read_u32_le(slice, 8)?;
    let is_init = slice[12];
    let big_endian_checksum = slice[13] != 0;
    let raw_sz = read_u16_le(slice, 14)?;
    let page_size = if raw_sz == 1 {
        65536
    } else {
        u32::from(raw_sz)
    };
    let mx_frame = read_u32_le(slice, 16)?;
    let n_page = read_u32_le(slice, 20)?;
    let frame_checksum = (read_u32_le(slice, 24)?, read_u32_le(slice, 28)?);
    // SQLite copies aSalt verbatim from the WAL header (big-endian byte order).
    let salt_1 = read_u32_be(slice, 32)?;
    let salt_2 = read_u32_be(slice, 36)?;
    let stored_checksum = (read_u32_le(slice, 40)?, read_u32_le(slice, 44)?);
    // WalIndexHdr checksum always uses native host endianness (LE on x86_64/wasm32).
    let expected_checksum = wal_checksum_bytes(false, &slice[0..40], (0, 0));
    let checksum_valid = stored_checksum == expected_checksum;

    Ok(WalIndexHeader {
        version,
        unused,
        i_change,
        is_init,
        big_endian_checksum,
        page_size,
        mx_frame,
        n_page,
        frame_checksum,
        salt_1,
        salt_2,
        stored_checksum,
        expected_checksum,
        checksum_valid,
    })
}

/// Decode the 136-byte SQLite WAL-index (`-shm`) header and `WalCkptInfo` block.
pub fn decode_shm(buf: &[u8]) -> Result<ShmDecoded, DecodeError> {
    if buf.len() < SHM_HEADER_TOTAL_LEN {
        return Err(DecodeError::Truncated {
            expected: SHM_HEADER_TOTAL_LEN,
            actual: buf.len(),
        });
    }

    let header_0 = decode_wal_index_hdr(&buf[0..48])?;
    let header_1 = decode_wal_index_hdr(&buf[48..96])?;
    let headers_match = buf[0..48] == buf[48..96];

    let n_backfill = read_u32_le(buf, 96)?;
    let read_marks = [
        read_u32_le(buf, 100)?,
        read_u32_le(buf, 104)?,
        read_u32_le(buf, 108)?,
        read_u32_le(buf, 112)?,
        read_u32_le(buf, 116)?,
    ];
    let mut locks = [0u8; 8];
    locks.copy_from_slice(&buf[120..128]);
    let n_backfill_attempted = read_u32_le(buf, 128)?;
    let not_used_0 = read_u32_le(buf, 132)?;

    let spans = vec![
        ByteSpan::new(0, 48, "shm.hdr0", "WalIndexHdr copy 0 (48 B)"),
        ByteSpan::new(
            16,
            20,
            "shm.mx_frame",
            format!("mxFrame = {}", header_0.mx_frame),
        ),
        ByteSpan::new(20, 24, "shm.n_page", format!("nPage = {}", header_0.n_page)),
        ByteSpan::new(
            32,
            40,
            "shm.salts",
            format!("aSalt 0x{:08x}/0x{:08x}", header_0.salt_1, header_0.salt_2),
        ),
        ByteSpan::new(48, 96, "shm.hdr1", "WalIndexHdr copy 1 (48 B)"),
        ByteSpan::new(
            96,
            100,
            "shm.n_backfill",
            format!("nBackfill = {n_backfill}"),
        ),
        ByteSpan::new(100, 120, "shm.read_marks", "aReadMark[0..5] (20 B)"),
        ByteSpan::new(120, 128, "shm.locks", "aLock[0..8] (8 B)"),
        ByteSpan::new(
            128,
            132,
            "shm.n_backfill_attempted",
            format!("nBackfillAttempted = {n_backfill_attempted}"),
        ),
    ];

    Ok(ShmDecoded {
        file_len: buf.len(),
        header_0,
        header_1,
        headers_match,
        ckpt_info: WalCkptInfo {
            n_backfill,
            read_marks,
            locks,
            n_backfill_attempted,
            not_used_0,
        },
        spans,
    })
}
