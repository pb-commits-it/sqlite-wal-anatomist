use wal_anatomist_wasm::btree::{
    decode_btree_page, decode_btree_page_slice, decode_db_header, decode_varint, BTreePageKind,
};
use wal_anatomist_wasm::shm::{decode_shm, READMARK_NOT_USED};
use wal_anatomist_wasm::wal::{
    compute_frame_checksum_diff, decode_wal, diff_wal_bytes, wal_checksum_bytes, FrameStatus,
    WAL_MAGIC_BE, WAL_MAGIC_LE,
};

const SAMPLE_DB: &[u8] = include_bytes!("fixtures/sample.db");
const SAMPLE_WAL: &[u8] = include_bytes!("fixtures/sample.db-wal");
const SAMPLE_SHM: &[u8] = include_bytes!("fixtures/sample.db-shm");

#[test]
fn decodes_real_sqlite_db_header_and_btree_pages() {
    let hdr = decode_db_header(SAMPLE_DB).expect("valid 100-byte SQLite header");
    assert_eq!(hdr.page_size, 4096);
    assert_eq!(hdr.write_version, 2, "WAL mode sets write_version=2");
    assert_eq!(hdr.read_version, 2, "WAL mode sets read_version=2");
    assert_eq!(hdr.db_page_count, 2);
    assert_eq!(hdr.text_encoding, 1, "UTF-8 encoding");
    assert!(!hdr.spans.is_empty());

    let pg1 = decode_btree_page(SAMPLE_DB, 1, hdr.page_size).expect("decode page 1");
    assert_eq!(pg1.kind, BTreePageKind::TableLeaf);
    assert_eq!(pg1.header_offset, 100);
    assert_eq!(pg1.cell_count, 1, "sqlite_schema has ledger table entry");
    assert_eq!(pg1.cells.len(), 1);
    assert!(pg1.cells[0].preview.contains("ledger"));

    let pg2 = decode_btree_page(SAMPLE_DB, 2, hdr.page_size).expect("decode page 2");
    assert_eq!(pg2.kind, BTreePageKind::TableLeaf);
    assert_eq!(pg2.header_offset, 0);
    assert_eq!(pg2.cell_count, 1, "page 2 holds initial treasury row");
    assert_eq!(pg2.cells[0].rowid, Some(1));
    assert!(pg2.cells[0].preview.contains("treasury"));
}

#[test]
fn decodes_real_sqlite_wal_and_detects_stale_salt_tail() {
    let wal = decode_wal(SAMPLE_WAL).expect("valid WAL fixture");
    assert_eq!(wal.header.magic, WAL_MAGIC_LE);
    assert!(!wal.header.big_endian_checksum);
    assert_eq!(wal.header.format_version, 3_007_000);
    assert_eq!(wal.header.page_size, 4096);
    assert!(wal.header.checksum_valid);
    assert_eq!(wal.frames.len(), 3);

    // Frames 1 and 2 belong to ckpt_seq=1; Frame 3 is a stale-salt frame from ckpt_seq=0
    assert_eq!(wal.frames[0].status, FrameStatus::Valid);
    assert_eq!(wal.frames[0].db_size_on_commit, 2);
    assert_eq!(wal.frames[1].status, FrameStatus::Valid);
    assert_eq!(wal.frames[1].db_size_on_commit, 2);
    assert_eq!(wal.frames[2].status, FrameStatus::SaltMismatch);

    assert_eq!(wal.first_invalid_frame, Some(3));
    assert_eq!(wal.last_valid_commit_frame, Some(2));
    assert_eq!(wal.recovered_db_pages, Some(2));
}

#[test]
fn detects_single_bit_flip_in_wal_payload_and_cascades_after_break() {
    let mut mutated = SAMPLE_WAL.to_vec();
    // Flip 1 bit in Frame 1 page payload (offset 32 + 24 + 128)
    let flip_offset = 32 + 24 + 128;
    mutated[flip_offset] ^= 0x01;

    let wal = decode_wal(&mutated).expect("decode mutated WAL");
    assert!(wal.header.checksum_valid);
    assert_eq!(wal.frames[0].status, FrameStatus::ChecksumMismatch);
    assert_ne!(
        wal.frames[0].expected_checksum,
        wal.frames[0].stored_checksum
    );
    // Frame 2 chains off Frame 1's checksum, so it is invalidated after break
    assert_eq!(wal.frames[1].status, FrameStatus::AfterBreak);
    assert_eq!(wal.first_invalid_frame, Some(1));
    assert_eq!(wal.last_valid_commit_frame, None);
}

#[test]
fn verifies_big_endian_wal_checksum_variant() {
    let page_size = 4096usize;
    let mut buf = vec![0u8; 32 + 24 + page_size];
    buf[0..4].copy_from_slice(&WAL_MAGIC_BE.to_be_bytes());
    buf[4..8].copy_from_slice(&3_007_000u32.to_be_bytes());
    buf[8..12].copy_from_slice(&(page_size as u32).to_be_bytes());
    buf[12..16].copy_from_slice(&1u32.to_be_bytes());
    buf[16..20].copy_from_slice(&0x1122_3344u32.to_be_bytes());
    buf[20..24].copy_from_slice(&0x5566_7788u32.to_be_bytes());
    let (hs0, hs1) = wal_checksum_bytes(true, &buf[0..24], (0, 0));
    buf[24..28].copy_from_slice(&hs0.to_be_bytes());
    buf[28..32].copy_from_slice(&hs1.to_be_bytes());

    let f = &mut buf[32..];
    f[0..4].copy_from_slice(&1u32.to_be_bytes());
    f[4..8].copy_from_slice(&1u32.to_be_bytes());
    f[8..12].copy_from_slice(&0x1122_3344u32.to_be_bytes());
    f[12..16].copy_from_slice(&0x5566_7788u32.to_be_bytes());
    f[24] = 0x0d;
    let c1 = wal_checksum_bytes(true, &f[0..8], (hs0, hs1));
    let (fs0, fs1) = wal_checksum_bytes(true, &f[24..24 + page_size], c1);
    f[16..20].copy_from_slice(&fs0.to_be_bytes());
    f[20..24].copy_from_slice(&fs1.to_be_bytes());

    let wal = decode_wal(&buf).expect("decode synthetic BE WAL");
    assert!(wal.header.big_endian_checksum);
    assert!(wal.header.checksum_valid);
    assert_eq!(wal.frames.len(), 1);
    assert_eq!(wal.frames[0].status, FrameStatus::Valid);
    assert_eq!(wal.last_valid_commit_frame, Some(1));
}

#[test]
fn decodes_real_sqlite_shm_index_and_matches_wal_salts() {
    let wal = decode_wal(SAMPLE_WAL).expect("valid WAL");
    let shm = decode_shm(SAMPLE_SHM).expect("valid 136B SHM");

    assert!(shm.headers_match, "copy 0 and copy 1 of walIndexHdr agree");
    assert!(shm.header_0.checksum_valid);
    assert!(shm.header_1.checksum_valid);
    assert_eq!(shm.header_0.version, 3_007_000);
    assert_eq!(shm.header_0.page_size, 4096);
    assert_eq!(shm.header_0.mx_frame, 2);
    assert_eq!(shm.header_0.n_page, 2);
    assert_eq!(shm.header_0.salt_1, wal.header.salt_1);
    assert_eq!(shm.header_0.salt_2, wal.header.salt_2);
    assert_eq!(shm.ckpt_info.read_marks[0], 0);
    assert_eq!(shm.ckpt_info.read_marks[1], 2);
    assert_eq!(shm.ckpt_info.read_marks[2], READMARK_NOT_USED);
    assert!(!shm.spans.is_empty());
}

#[test]
fn handles_sqlite_varint_edges_and_rejects_malformed_inputs_without_panic() {
    assert_eq!(decode_varint(&[0x00]).unwrap(), (0, 1));
    assert_eq!(decode_varint(&[0x7f]).unwrap(), (127, 1));
    assert_eq!(decode_varint(&[0x81, 0x00]).unwrap(), (128, 2));
    // 9-byte max varint uses all 8 bits of byte 8 -> u64::MAX
    let max9 = [0xff; 9];
    assert_eq!(decode_varint(&max9).unwrap(), (u64::MAX, 9));
    assert!(decode_varint(&[]).is_err());
    assert!(decode_varint(&[0x81]).is_err());

    assert!(decode_db_header(&[0u8; 50]).is_err());
    assert!(decode_wal(&[0u8; 16]).is_err());
    assert!(decode_shm(&[0u8; 100]).is_err());

    // Malformed WAL with bogus page_size=0 must error cleanly
    let mut bad_wal = SAMPLE_WAL[0..32].to_vec();
    bad_wal[8..12].copy_from_slice(&0u32.to_be_bytes());
    assert!(decode_wal(&bad_wal).is_err());

    // Malformed B-tree page with out-of-bounds cell pointer must not panic
    let mut bad_page = vec![0u8; 4096];
    bad_page[0] = 0x0d;
    bad_page[3..5].copy_from_slice(&1u16.to_be_bytes());
    bad_page[5..7].copy_from_slice(&4000u16.to_be_bytes());
    bad_page[8..10].copy_from_slice(&4095u16.to_be_bytes());
    let decoded =
        decode_btree_page_slice(&bad_page, 2, false, 0).expect("malformed cell yields warning");
    assert_eq!(decoded.cells.len(), 0);
    assert!(!decoded.warnings.is_empty());

    // Regression: WAL frame with page_no == 0 must be rejected as ZeroPage.
    let mut zero_pg_wal = SAMPLE_WAL.to_vec();
    zero_pg_wal[32..36].copy_from_slice(&0u32.to_be_bytes());
    let zwal = decode_wal(&zero_pg_wal).expect("decode zero-page WAL");
    assert_eq!(zwal.frames[0].status, FrameStatus::ZeroPage);
    assert_eq!(zwal.first_invalid_frame, Some(1));
    assert_eq!(zwal.last_valid_commit_frame, None);

    // Regression: WAL format_version != 3007000 sets format_valid=false.
    let mut bad_fmt_wal = SAMPLE_WAL.to_vec();
    bad_fmt_wal[4..8].copy_from_slice(&9999u32.to_be_bytes());
    let fwal = decode_wal(&bad_fmt_wal).expect("decode bad format WAL");
    assert!(!fwal.header.format_valid);
    assert_eq!(fwal.first_invalid_frame, Some(0));
}

#[test]
fn wal_decode_frame_order_prefers_salt_mismatch_over_zero_page() {
    // R8: SQLite 3.49.2 walDecodeFrame checks (1) salt -> (2) page_no != 0 -> (3) checksum.
    let mut mutated = SAMPLE_WAL.to_vec();
    // Corrupt Frame 1 with BOTH page_no == 0 AND mismatched salt_1.
    mutated[32..36].copy_from_slice(&0u32.to_be_bytes());
    mutated[32 + 8] ^= 0x01;
    let decoded = decode_wal(&mutated).expect("decode frame with both bad salt and zero page");
    assert_eq!(
        decoded.frames[0].status,
        FrameStatus::SaltMismatch,
        "Check #1 (salt match) must take precedence over Check #2 (page_no != 0)"
    );
    assert_eq!(decoded.first_invalid_frame, Some(1));
    assert!(decoded.frames[0]
        .halt_reason
        .as_deref()
        .unwrap_or("")
        .contains("Check #1"));
}

#[test]
fn computes_exact_frame_checksum_diff_salt_xor_sectors_and_wal_byte_diff() {
    // 1. LE WAL: flip 1 bit in Frame 1 payload sector 7 (offset 32 + 24 + 3600)
    let mut mutated = SAMPLE_WAL.to_vec();
    let flip_off = 32 + 24 + 3600;
    mutated[flip_off] ^= 0x01;

    let diff = compute_frame_checksum_diff(&mutated, 1, Some(SAMPLE_WAL))
        .expect("compute Frame 1 checksum diff");
    assert_eq!(diff.frame_index, 1);
    assert_eq!(diff.status, FrameStatus::ChecksumMismatch);
    assert!(diff.salt_matches);
    assert_eq!(diff.salt_byte_xor, [0u8; 8]);
    assert!(diff.s0_xor != 0 || diff.s1_xor != 0);
    assert_eq!(
        diff.differing_bits,
        diff.s0_xor.count_ones() + diff.s1_xor.count_ones()
    );
    for i in 0..8 {
        assert_eq!(
            diff.checksum_byte_xor[i],
            diff.stored_bytes[i] ^ diff.expected_bytes[i]
        );
    }
    assert_eq!(diff.sector_checkpoints.len(), 8);
    assert_eq!(diff.sector_checkpoints[0].matches_baseline, Some(true));
    assert_eq!(diff.sector_checkpoints[7].matches_baseline, Some(false));

    let wal_diff = diff_wal_bytes(SAMPLE_WAL, &mutated);
    assert_eq!(wal_diff.changed_bytes, 1);
    assert_eq!(wal_diff.runs.len(), 1);
    assert_eq!(wal_diff.runs[0].start, flip_off);
    assert_eq!(wal_diff.runs[0].end, flip_off + 1);

    // 2. Salt-mismatch on Frame 3 of SAMPLE_WAL: salt XOR non-zero!
    let diff3 = compute_frame_checksum_diff(SAMPLE_WAL, 3, None).expect("Frame 3 diff");
    assert_eq!(diff3.status, FrameStatus::SaltMismatch);
    assert!(!diff3.salt_matches);
    assert!(diff3.salt_byte_xor.iter().any(|&b| b != 0));

    // 3. BE WAL salt-only mutation leaves checksum matching while salt_byte_xor != 0
    let page_size = 4096usize;
    let mut be_wal = vec![0u8; 32 + 24 + page_size];
    be_wal[0..4].copy_from_slice(&WAL_MAGIC_BE.to_be_bytes());
    be_wal[4..8].copy_from_slice(&3_007_000u32.to_be_bytes());
    be_wal[8..12].copy_from_slice(&(page_size as u32).to_be_bytes());
    be_wal[16..20].copy_from_slice(&0x1122_3344u32.to_be_bytes());
    be_wal[20..24].copy_from_slice(&0x5566_7788u32.to_be_bytes());
    let (hs0, hs1) = wal_checksum_bytes(true, &be_wal[0..24], (0, 0));
    be_wal[24..28].copy_from_slice(&hs0.to_be_bytes());
    be_wal[28..32].copy_from_slice(&hs1.to_be_bytes());
    {
        let f = &mut be_wal[32..];
        f[0..4].copy_from_slice(&1u32.to_be_bytes());
        f[4..8].copy_from_slice(&1u32.to_be_bytes());
        f[8..12].copy_from_slice(&0x1122_3345u32.to_be_bytes()); // salt_1 ^= 1
        f[12..16].copy_from_slice(&0x5566_7788u32.to_be_bytes());
        let mid = wal_checksum_bytes(true, &f[0..8], (hs0, hs1));
        let (fs0, fs1) = wal_checksum_bytes(true, &f[24..24 + page_size], mid);
        f[16..20].copy_from_slice(&fs0.to_be_bytes());
        f[20..24].copy_from_slice(&fs1.to_be_bytes());
    }
    let be_diff = compute_frame_checksum_diff(&be_wal, 1, None).expect("BE Frame 1 diff");
    assert_eq!(be_diff.status, FrameStatus::SaltMismatch);
    assert!(!be_diff.salt_matches);
    assert_eq!(be_diff.salt_byte_xor, [0, 0, 0, 1, 0, 0, 0, 0]);
    assert_eq!(
        be_diff.differing_bits, 0,
        "salts at [+8..+16) are excluded from (s0, s1) checksum"
    );
}
