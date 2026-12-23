//! SQLite 3 Write-Ahead Log (`-wal`) binary decoder and rolling checksum verifier.

use crate::error::{read_u32_be, validate_page_size, ByteSpan, DecodeError};
use serde::{Deserialize, Serialize};

/// WAL magic indicating little-endian 32-bit words in rolling checksums.
pub const WAL_MAGIC_LE: u32 = 0x377f_0682;
/// WAL magic indicating big-endian 32-bit words in rolling checksums.
pub const WAL_MAGIC_BE: u32 = 0x377f_0683;
/// Size of the WAL file header in bytes.
pub const WAL_HEADER_LEN: usize = 32;
/// Size of each WAL frame header in bytes.
pub const WAL_FRAME_HEADER_LEN: usize = 24;
/// Upper bound on decoded frames to prevent unbounded allocations on huge buffers.
const MAX_DECODED_FRAMES: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalHeader {
    pub magic: u32,
    pub big_endian_checksum: bool,
    pub format_version: u32,
    pub format_valid: bool,
    pub page_size: u32,
    pub checkpoint_seq: u32,
    pub salt_1: u32,
    pub salt_2: u32,
    pub stored_checksum: (u32, u32),
    pub expected_checksum: (u32, u32),
    pub checksum_valid: bool,
    pub spans: Vec<ByteSpan>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FrameStatus {
    Valid,
    ZeroPage,
    SaltMismatch,
    ChecksumMismatch,
    AfterBreak,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalFrame {
    pub index: u32,
    pub file_offset: usize,
    pub page_no: u32,
    pub db_size_on_commit: u32,
    pub is_commit: bool,
    pub salt_1: u32,
    pub salt_2: u32,
    pub stored_checksum: (u32, u32),
    pub expected_checksum: (u32, u32),
    pub status: FrameStatus,
    pub spans: Vec<ByteSpan>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalFileDecoded {
    pub file_len: usize,
    pub header: WalHeader,
    pub frames: Vec<WalFrame>,
    pub frames_truncated: bool,
    pub trailing_bytes: usize,
    pub first_invalid_frame: Option<u32>,
    pub last_valid_commit_frame: Option<u32>,
    pub recovered_db_pages: Option<u32>,
}

/// Recompute SQLite's `walChecksumBytes` over 8-byte chunks.
pub fn wal_checksum_bytes(big_endian: bool, data: &[u8], init: (u32, u32)) -> (u32, u32) {
    let (mut s0, mut s1) = init;
    for chunk in data.chunks_exact(8) {
        let b0 = [chunk[0], chunk[1], chunk[2], chunk[3]];
        let b1 = [chunk[4], chunk[5], chunk[6], chunk[7]];
        let (x0, x1) = if big_endian {
            (u32::from_be_bytes(b0), u32::from_be_bytes(b1))
        } else {
            (u32::from_le_bytes(b0), u32::from_le_bytes(b1))
        };
        s0 = s0.wrapping_add(x0).wrapping_add(s1);
        s1 = s1.wrapping_add(x1).wrapping_add(s0);
    }
    (s0, s1)
}

/// Decode a SQLite `-wal` binary buffer, verifying header and cumulative frame checksums.
pub fn decode_wal(buf: &[u8]) -> Result<WalFileDecoded, DecodeError> {
    if buf.len() < WAL_HEADER_LEN {
        return Err(DecodeError::Truncated {
            expected: WAL_HEADER_LEN,
            actual: buf.len(),
        });
    }

    let magic = read_u32_be(buf, 0)?;
    let big_endian_checksum = match magic {
        WAL_MAGIC_LE => false,
        WAL_MAGIC_BE => true,
        other => {
            return Err(DecodeError::InvalidMagic {
                found: format!("0x{other:08x}"),
            })
        }
    };
    let format_version = read_u32_be(buf, 4)?;
    let format_valid = format_version == 3_007_000;
    let page_size_u32 = read_u32_be(buf, 8)?;
    let page_size = validate_page_size(page_size_u32)?;
    let checkpoint_seq = read_u32_be(buf, 12)?;
    let salt_1 = read_u32_be(buf, 16)?;
    let salt_2 = read_u32_be(buf, 20)?;
    let stored_hdr = (read_u32_be(buf, 24)?, read_u32_be(buf, 28)?);
    let expected_hdr = wal_checksum_bytes(big_endian_checksum, &buf[0..24], (0, 0));
    let hdr_valid = stored_hdr == expected_hdr;

    let header = WalHeader {
        magic,
        big_endian_checksum,
        format_version,
        format_valid,
        page_size: page_size_u32,
        checkpoint_seq,
        salt_1,
        salt_2,
        stored_checksum: stored_hdr,
        expected_checksum: expected_hdr,
        checksum_valid: hdr_valid,
        spans: vec![
            ByteSpan::new(0, 4, "wal.magic", format!("Magic 0x{magic:08x}")),
            ByteSpan::new(4, 8, "wal.format", format!("Format {format_version}")),
            ByteSpan::new(8, 12, "wal.page_size", format!("Page size {page_size} B")),
            ByteSpan::new(12, 16, "wal.ckpt_seq", format!("Ckpt seq {checkpoint_seq}")),
            ByteSpan::new(16, 20, "wal.salt_1", format!("Salt-1 0x{salt_1:08x}")),
            ByteSpan::new(20, 24, "wal.salt_2", format!("Salt-2 0x{salt_2:08x}")),
            ByteSpan::new(24, 32, "wal.checksum", "Header checksum (s0, s1)"),
        ],
    };

    let frame_stride = WAL_FRAME_HEADER_LEN + page_size;
    let body = &buf[WAL_HEADER_LEN..];
    let total_frames = body.len() / frame_stride;
    let frames_truncated = total_frames > MAX_DECODED_FRAMES;
    let frame_count = total_frames.min(MAX_DECODED_FRAMES);
    let trailing_bytes = body.len() % frame_stride;

    let mut frames = Vec::with_capacity(frame_count);
    let mut running_cksum = expected_hdr;
    let mut broken = !(hdr_valid && format_valid);
    let mut first_invalid_frame = if broken { Some(0) } else { None };
    let mut last_valid_commit_frame = None;
    let mut recovered_db_pages = None;

    for i in 0..frame_count {
        let off = WAL_HEADER_LEN + i * frame_stride;
        let f = &buf[off..off + frame_stride];
        let page_no = read_u32_be(f, 0)?;
        let db_size_on_commit = read_u32_be(f, 4)?;
        let f_salt_1 = read_u32_be(f, 8)?;
        let f_salt_2 = read_u32_be(f, 12)?;
        let stored_cksum = (read_u32_be(f, 16)?, read_u32_be(f, 20)?);

        let mid = wal_checksum_bytes(big_endian_checksum, &f[0..8], running_cksum);
        let expected_cksum = wal_checksum_bytes(
            big_endian_checksum,
            &f[WAL_FRAME_HEADER_LEN..frame_stride],
            mid,
        );
        let frame_idx = (i + 1) as u32;
        let salt_ok = f_salt_1 == salt_1 && f_salt_2 == salt_2;

        let status = if broken {
            FrameStatus::AfterBreak
        } else if page_no == 0 {
            broken = true;
            first_invalid_frame = Some(frame_idx);
            FrameStatus::ZeroPage
        } else if !salt_ok {
            broken = true;
            first_invalid_frame = Some(frame_idx);
            FrameStatus::SaltMismatch
        } else if expected_cksum != stored_cksum {
            broken = true;
            first_invalid_frame = Some(frame_idx);
            FrameStatus::ChecksumMismatch
        } else {
            running_cksum = expected_cksum;
            if db_size_on_commit > 0 {
                last_valid_commit_frame = Some(frame_idx);
                recovered_db_pages = Some(db_size_on_commit);
            }
            FrameStatus::Valid
        };

        let spans = vec![
            ByteSpan::new(
                off,
                off + 4,
                format!("f{frame_idx}.page_no"),
                format!("Page #{page_no}"),
            ),
            ByteSpan::new(
                off + 4,
                off + 8,
                format!("f{frame_idx}.db_size"),
                format!("Commit db_size={db_size_on_commit}"),
            ),
            ByteSpan::new(
                off + 8,
                off + 16,
                format!("f{frame_idx}.salts"),
                format!("Salts 0x{f_salt_1:08x}/0x{f_salt_2:08x}"),
            ),
            ByteSpan::new(
                off + 16,
                off + 24,
                format!("f{frame_idx}.cksum"),
                "Cumulative (s0, s1)",
            ),
            ByteSpan::new(
                off + 24,
                off + frame_stride,
                format!("f{frame_idx}.payload"),
                format!("Page payload ({page_size} B)"),
            ),
        ];

        frames.push(WalFrame {
            index: frame_idx,
            file_offset: off,
            page_no,
            db_size_on_commit,
            is_commit: db_size_on_commit > 0,
            salt_1: f_salt_1,
            salt_2: f_salt_2,
            stored_checksum: stored_cksum,
            expected_checksum: expected_cksum,
            status,
            spans,
        });
    }

    Ok(WalFileDecoded {
        file_len: buf.len(),
        header,
        frames,
        frames_truncated,
        trailing_bytes,
        first_invalid_frame,
        last_valid_commit_frame,
        recovered_db_pages,
    })
}
