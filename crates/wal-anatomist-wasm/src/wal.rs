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
/// Sector size in bytes for on-demand payload divergence inspection.
const SECTOR_BYTES: usize = 512;
/// Maximum contiguous byte diff runs reported in `WalByteDiffSummary`.
const MAX_DIFF_RUNS: usize = 32;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub halt_reason: Option<String>,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SectorChecksumPoint {
    pub sector_index: u32,
    pub byte_start: usize,
    pub byte_end: usize,
    pub running_s0: u32,
    pub running_s1: u32,
    pub matches_baseline: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrameChecksumDiff {
    pub frame_index: u32,
    pub status: FrameStatus,
    pub seed_checksum: (u32, u32),
    pub header_mid_checksum: (u32, u32),
    pub stored_bytes: [u8; 8],
    pub expected_bytes: [u8; 8],
    pub checksum_byte_xor: [u8; 8],
    pub s0_xor: u32,
    pub s1_xor: u32,
    pub differing_bits: u32,
    pub header_salt_bytes: [u8; 8],
    pub frame_salt_bytes: [u8; 8],
    pub salt_byte_xor: [u8; 8],
    pub salt_matches: bool,
    pub sector_checkpoints: Vec<SectorChecksumPoint>,
    pub halt_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ByteDiffRun {
    pub start: usize,
    pub end: usize,
    pub len: usize,
    pub sample_before: Vec<u8>,
    pub sample_after: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalByteDiffSummary {
    pub baseline_len: usize,
    pub current_len: usize,
    pub changed_bytes: usize,
    pub runs: Vec<ByteDiffRun>,
    pub runs_truncated: bool,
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

fn format_halt_reason(
    status: FrameStatus,
    expected_eq_stored: bool,
    first_invalid: Option<u32>,
) -> Option<String> {
    match status {
        FrameStatus::Valid => None,
        FrameStatus::SaltMismatch => Some(if expected_eq_stored {
            "Check #1 (salt match) halted walDecodeFrame before check #2 (page_no != 0) and check #3 (rolling checksum): checksum still matches because salts at [+8..+16) are excluded from (s0, s1).".to_string()
        } else {
            "Check #1 (salt match) halted walDecodeFrame before check #2 (page_no != 0) and check #3 (rolling checksum): frame salts diverge from the WAL header.".to_string()
        }),
        FrameStatus::ZeroPage => Some(
            "Check #2 (page_no != 0) halted walDecodeFrame after check #1 (salt match) passed and before check #3 (rolling checksum): frame header has page_no = 0.".to_string(),
        ),
        FrameStatus::ChecksumMismatch => Some(
            "Check #3 (rolling (s0, s1) checksum) halted walDecodeFrame after check #1 (salt match) and check #2 (page_no != 0) passed.".to_string(),
        ),
        FrameStatus::AfterBreak => Some(match first_invalid {
            Some(0) => "Unreplayed after invalid WAL header (offset 0..32).".to_string(),
            Some(k) => format!(
                "Unreplayed tail after upstream break at Frame {k}: rolling (s0, s1) chain cannot be trusted past Frame {k}."
            ),
            None => "Unreplayed tail after upstream checksum break.".to_string(),
        }),
    }
}

/// Decode a SQLite `-wal` binary buffer, verifying header and cumulative frame checksums
/// in exact SQLite 3.49.2 `walDecodeFrame` order: (1) salt -> (2) `page_no != 0` -> (3) `(s0, s1)`.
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

        // Exact SQLite 3.49.2 walDecodeFrame order (R8):
        // (1) salt match -> (2) page_no != 0 -> (3) rolling (s0, s1) checksum.
        let status = if broken {
            FrameStatus::AfterBreak
        } else if !salt_ok {
            broken = true;
            first_invalid_frame = Some(frame_idx);
            FrameStatus::SaltMismatch
        } else if page_no == 0 {
            broken = true;
            first_invalid_frame = Some(frame_idx);
            FrameStatus::ZeroPage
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

        let halt_reason =
            format_halt_reason(status, expected_cksum == stored_cksum, first_invalid_frame);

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
            halt_reason,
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

/// On-demand byte-level rolling checksum `(s0, s1)`, salt XOR, and 512 B sector
/// divergence inspection for a single 1-based WAL frame (`R8`).
pub fn compute_frame_checksum_diff(
    wal_bytes: &[u8],
    frame_index: u32,
    baseline: Option<&[u8]>,
) -> Option<FrameChecksumDiff> {
    if frame_index == 0 || wal_bytes.len() < WAL_HEADER_LEN {
        return None;
    }
    let magic = read_u32_be(wal_bytes, 0).ok()?;
    let big_endian = match magic {
        WAL_MAGIC_LE => false,
        WAL_MAGIC_BE => true,
        _ => return None,
    };
    let format_valid = read_u32_be(wal_bytes, 4).ok()? == 3_007_000;
    let page_size = validate_page_size(read_u32_be(wal_bytes, 8).ok()?).ok()?;
    let hdr_salt_1 = read_u32_be(wal_bytes, 16).ok()?;
    let hdr_salt_2 = read_u32_be(wal_bytes, 20).ok()?;
    let stored_hdr = (
        read_u32_be(wal_bytes, 24).ok()?,
        read_u32_be(wal_bytes, 28).ok()?,
    );
    let expected_hdr = wal_checksum_bytes(big_endian, &wal_bytes[0..24], (0, 0));
    let hdr_valid = stored_hdr == expected_hdr;

    let frame_stride = WAL_FRAME_HEADER_LEN + page_size;
    let total_frames = (wal_bytes.len() - WAL_HEADER_LEN) / frame_stride;
    let target_zero = (frame_index as usize).checked_sub(1)?;
    if target_zero >= total_frames || target_zero >= MAX_DECODED_FRAMES {
        return None;
    }

    let mut running_cksum = expected_hdr;
    let mut broken = !(hdr_valid && format_valid);
    let mut first_invalid = if broken { Some(0u32) } else { None };

    for i in 0..=target_zero {
        let off = WAL_HEADER_LEN + i * frame_stride;
        let f = &wal_bytes[off..off + frame_stride];
        let page_no = read_u32_be(f, 0).ok()?;
        let f_salt_1 = read_u32_be(f, 8).ok()?;
        let f_salt_2 = read_u32_be(f, 12).ok()?;
        let stored_cksum = (read_u32_be(f, 16).ok()?, read_u32_be(f, 20).ok()?);
        let seed_checksum = running_cksum;
        let header_mid_checksum = wal_checksum_bytes(big_endian, &f[0..8], seed_checksum);

        if i < target_zero {
            let expected_cksum = wal_checksum_bytes(
                big_endian,
                &f[WAL_FRAME_HEADER_LEN..frame_stride],
                header_mid_checksum,
            );
            let salt_ok = f_salt_1 == hdr_salt_1 && f_salt_2 == hdr_salt_2;
            if !broken {
                if !salt_ok || page_no == 0 || expected_cksum != stored_cksum {
                    broken = true;
                    first_invalid = Some((i + 1) as u32);
                } else {
                    running_cksum = expected_cksum;
                }
            }
            continue;
        }

        // Target frame: step 512 B sectors to produce running (s0, s1) checkpoints.
        let mut sec_ck = header_mid_checksum;
        let payload = &f[WAL_FRAME_HEADER_LEN..frame_stride];
        let mut sector_checkpoints = Vec::with_capacity(payload.len().div_ceil(SECTOR_BYTES));
        for (sec_idx, chunk) in payload.chunks(SECTOR_BYTES).enumerate() {
            sec_ck = wal_checksum_bytes(big_endian, chunk, sec_ck);
            let byte_start = off + WAL_FRAME_HEADER_LEN + sec_idx * SECTOR_BYTES;
            let byte_end = byte_start + chunk.len();
            let matches_baseline =
                baseline.map(|base| base.get(byte_start..byte_end) == Some(chunk));
            sector_checkpoints.push(SectorChecksumPoint {
                sector_index: sec_idx as u32,
                byte_start,
                byte_end,
                running_s0: sec_ck.0,
                running_s1: sec_ck.1,
                matches_baseline,
            });
        }

        let expected_cksum = sec_ck;
        let salt_matches = f_salt_1 == hdr_salt_1 && f_salt_2 == hdr_salt_2;
        let status = if broken {
            FrameStatus::AfterBreak
        } else if !salt_matches {
            first_invalid = Some(frame_index);
            FrameStatus::SaltMismatch
        } else if page_no == 0 {
            first_invalid = Some(frame_index);
            FrameStatus::ZeroPage
        } else if expected_cksum != stored_cksum {
            first_invalid = Some(frame_index);
            FrameStatus::ChecksumMismatch
        } else {
            FrameStatus::Valid
        };

        let mut stored_bytes = [0u8; 8];
        stored_bytes.copy_from_slice(&f[16..24]);
        let mut expected_bytes = [0u8; 8];
        expected_bytes[0..4].copy_from_slice(&expected_cksum.0.to_be_bytes());
        expected_bytes[4..8].copy_from_slice(&expected_cksum.1.to_be_bytes());
        let checksum_byte_xor = std::array::from_fn(|j| stored_bytes[j] ^ expected_bytes[j]);
        let s0_xor = stored_cksum.0 ^ expected_cksum.0;
        let s1_xor = stored_cksum.1 ^ expected_cksum.1;
        let differing_bits = s0_xor.count_ones() + s1_xor.count_ones();

        let mut header_salt_bytes = [0u8; 8];
        header_salt_bytes.copy_from_slice(&wal_bytes[16..24]);
        let mut frame_salt_bytes = [0u8; 8];
        frame_salt_bytes.copy_from_slice(&f[8..16]);
        let salt_byte_xor = std::array::from_fn(|j| header_salt_bytes[j] ^ frame_salt_bytes[j]);

        let halt_reason = format_halt_reason(status, expected_cksum == stored_cksum, first_invalid);

        return Some(FrameChecksumDiff {
            frame_index,
            status,
            seed_checksum,
            header_mid_checksum,
            stored_bytes,
            expected_bytes,
            checksum_byte_xor,
            s0_xor,
            s1_xor,
            differing_bits,
            header_salt_bytes,
            frame_salt_bytes,
            salt_byte_xor,
            salt_matches,
            sector_checkpoints,
            halt_reason,
        });
    }
    None
}

/// Diff two WAL byte slices into up to 32 contiguous `ByteDiffRun`s.
pub fn diff_wal_bytes(baseline: &[u8], current: &[u8]) -> WalByteDiffSummary {
    let max_len = baseline.len().max(current.len());
    let mut changed_bytes = 0usize;
    let mut runs = Vec::new();
    let mut runs_truncated = false;
    let mut i = 0usize;

    while i < max_len {
        let differs = baseline.get(i) != current.get(i);
        if !differs {
            i += 1;
            continue;
        }
        let start = i;
        while i < max_len && baseline.get(i) != current.get(i) {
            i += 1;
        }
        let end = i;
        let len = end - start;
        changed_bytes += len;
        if runs.len() < MAX_DIFF_RUNS {
            let sample_end = end.min(start + 8);
            let sample_before = baseline
                .get(start..sample_end.min(baseline.len()))
                .unwrap_or(&[])
                .to_vec();
            let sample_after = current
                .get(start..sample_end.min(current.len()))
                .unwrap_or(&[])
                .to_vec();
            runs.push(ByteDiffRun {
                start,
                end,
                len,
                sample_before,
                sample_after,
            });
        } else {
            runs_truncated = true;
        }
    }

    WalByteDiffSummary {
        baseline_len: baseline.len(),
        current_len: current.len(),
        changed_bytes,
        runs,
        runs_truncated,
    }
}
