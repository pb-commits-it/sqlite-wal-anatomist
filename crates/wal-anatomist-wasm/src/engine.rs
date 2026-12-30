//! Safe Rust bridge to the C SQLite 3.49.2 + `anatomist_vfs` runtime.

#![allow(unsafe_code)]

use crate::btree::{decode_btree_page_in_image, decode_db_header, BTreePageDecoded, DbHeader};
use crate::shm::{decode_shm, ShmDecoded, READMARK_NOT_USED};
use crate::wal::{
    compute_frame_checksum_diff, decode_wal, diff_wal_bytes, FrameChecksumDiff, WalByteDiffSummary,
    WalFileDecoded,
};
use crate::ArenaFile;
use serde::{Deserialize, Serialize};
use std::ffi::CStr;
use std::sync::Mutex;

const SQLITE_OK: i32 = 0;
const SQLITE_BUSY: i32 = 5;
const SQLITE_LOCKED: i32 = 6;
const ANATOMIST_IMPORT_RECOVERY_FAILED: i32 = 200;
const SQLITE_SHM_NLOCK: usize = 8;
pub const MAX_CONNS: usize = 6;
const MAX_HANDLES: usize = 32;
const SHM_LOCK_NAMES: [&str; SQLITE_SHM_NLOCK] = [
    "WRITE", "CKPT", "RECOVER", "READ0", "READ1", "READ2", "READ3", "READ4",
];

#[repr(C)]
#[derive(Default)]
struct RawCkptStats {
    main_pages_written: u32,
    wal_truncated: u8,
    locks_ok_mask: u8,
    locks_busy_mask: u8,
}

#[repr(C)]
struct RawVfsEvent {
    seq: u32,
    conn_slot: u8,
    file_kind: u8,
    rc: i32,
    offset: u32,
    length: u32,
    detail: u32,
    op: [u8; 20],
}

extern "C" {
    fn anatomist_c_init(page_size: u32) -> i32;
    fn anatomist_c_exec_sql(conn_slot: u8, sql: *const u8, sql_len: usize) -> i32;
    fn anatomist_c_close_conn(conn_slot: u8) -> i32;
    fn anatomist_c_checkpoint_on(
        conn_slot: u8,
        mode: u8,
        out_log: *mut i32,
        out_ckpt: *mut i32,
    ) -> i32;
    fn anatomist_c_last_ckpt_stats(out: *mut RawCkptStats);
    fn anatomist_c_corrupt_byte(file_kind: u8, offset: u32, val: u8) -> i32;
    fn anatomist_c_inject_fault(
        fault_kind: u8,
        frame_index_1based: u32,
        param1: u32,
        param2: u32,
    ) -> i32;
    fn anatomist_c_truncate_wal(new_len: u32) -> i32;
    fn anatomist_c_power_cut(drop_unsynced_tail_frames: u32) -> i32;
    fn anatomist_c_load_arena(
        db_data: *const u8,
        db_len: u32,
        wal_data: *const u8,
        wal_len: u32,
        recover_now: u8,
    ) -> i32;
    fn anatomist_c_quick_check_status(
        out_ok: *mut i32,
        out_msg: *mut *const u8,
        out_len: *mut usize,
    ) -> i32;
    fn anatomist_c_import_flags(out_active: *mut u8, out_recovered: *mut u8);
    fn anatomist_c_import_recovery_error(out_len: *mut usize) -> *const u8;
    fn anatomist_c_arena_len(file_kind: u8) -> u32;
    fn anatomist_c_arena_read(file_kind: u8, offset: u32, dst: *mut u8, len: u32) -> i32;
    fn anatomist_c_event_count() -> u32;
    fn anatomist_c_event_at(idx: u32) -> *const RawVfsEvent;
    fn anatomist_c_shm_locks(out_shared: *mut u32, out_excl: *mut i8, cap: u32) -> i32;
    fn anatomist_c_handle_owners(out_owners: *mut i8, cap: u32) -> i32;
    fn anatomist_c_shm_live_marks(
        out_mx_frame: *mut u32,
        out_n_backfill: *mut u32,
        out_read_marks: *mut u32,
        mark_cap: u32,
    ) -> i32;
    fn anatomist_c_last_query_json(out_len: *mut usize) -> *const u8;
    fn anatomist_c_last_error(out_len: *mut usize) -> *const u8;
    fn anatomist_c_conn_in_tx(conn_slot: u8) -> i32;
    fn anatomist_c_conn_is_open(conn_slot: u8) -> i32;
    fn anatomist_c_conn_shm_busy_probes(conn_slot: u8) -> u32;
    fn anatomist_c_conn_snapshot_frame(conn_slot: u8, out_frame: *mut u32) -> i32;
    fn anatomist_c_last_extended_rc() -> i32;
    fn anatomist_c_memory_used() -> i64;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum CheckpointMode {
    Passive = 0,
    Full = 1,
    Restart = 2,
    Truncate = 3,
}

impl CheckpointMode {
    pub fn from_u8(raw: u8) -> Option<Self> {
        match raw {
            0 => Some(Self::Passive),
            1 => Some(Self::Full),
            2 => Some(Self::Restart),
            3 => Some(Self::Truncate),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum FaultKind {
    BitFlip = 0,
    TornSector = 1,
    TornTruncate = 2,
    SaltMismatch = 3,
    ZeroPage = 4,
}

impl FaultKind {
    pub fn from_u8(raw: u8) -> Option<Self> {
        match raw {
            0 => Some(Self::BitFlip),
            1 => Some(Self::TornSector),
            2 => Some(Self::TornTruncate),
            3 => Some(Self::SaltMismatch),
            4 => Some(Self::ZeroPage),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct QueryResult {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Option<String>>>,
    #[serde(default)]
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckpointResult {
    pub mode: CheckpointMode,
    pub conn_slot: u8,
    pub rc: i32,
    pub busy: bool,
    pub locked: bool,
    pub frames_available: bool,
    pub log_frames: i32,
    pub checkpointed_frames: i32,
    pub wal_len_before: usize,
    pub wal_len_after: usize,
    pub n_backfill_before: u32,
    pub n_backfill_after: u32,
    pub main_pages_written: u32,
    pub wal_truncated: bool,
    pub locks_acquired: Vec<String>,
    pub locks_busy: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VfsEvent {
    pub seq: u32,
    pub conn_slot: u8,
    pub file_kind: u8,
    pub rc: i32,
    pub offset: u32,
    pub length: u32,
    pub detail: u32,
    pub op: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShmLockSnapshot {
    pub shared_holders: [u32; SQLITE_SHM_NLOCK],
    pub excl_holder: [i8; SQLITE_SHM_NLOCK],
    pub shared_conn_slots: [Vec<u8>; SQLITE_SHM_NLOCK],
    pub excl_conn_slot: [Option<u8>; SQLITE_SHM_NLOCK],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReaderSlotSnapshot {
    pub conn_slot: u8,
    pub is_open: bool,
    pub in_tx: bool,
    pub read_mark_slot: Option<u8>,
    pub read_mark_frame: Option<u32>,
    pub snapshot_frame: Option<u32>,
    pub shm_busy_probes: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadMarkSlotDetail {
    pub slot: u8,
    pub lock_name: String,
    pub mark_frame: Option<u32>,
    pub unused: bool,
    pub holder_conns: Vec<u8>,
    pub excl_conn: Option<u8>,
    pub blocks_backfill: bool,
    pub blocks_truncate: bool,
    pub blocks_truncate_indirect: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotIsolationSummary {
    pub mx_frame: u32,
    pub n_backfill: u32,
    pub mx_safe_frame: u32,
    pub starved_frames: u32,
    pub starved_frame_bytes: usize,
    pub wal_unreclaimable_bytes: usize,
    pub read_mark_slots: [ReadMarkSlotDetail; 5],
    pub readers: Vec<ReaderSlotSnapshot>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImportOutcome {
    /// Arena swapped cleanly (and when `recover_now == true`, open + quick_check + schema read succeeded).
    Loaded,
    /// Arena swapped with imported bytes, but post-swap SQLite open/recovery failed.
    RecoveryFailed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportDiagnostics {
    pub page_size: u32,
    pub main_db_len: usize,
    pub wal_len: usize,
    pub db_write_version: u8,
    pub db_read_version: u8,
    pub wal_mode_header: bool,
    pub recovered: bool,
    pub quick_check_ok: Option<bool>,
    pub quick_check_message: Option<String>,
    pub recovery_error: Option<String>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineSnapshot {
    pub main_db_len: usize,
    pub wal_len: usize,
    pub shm_len: usize,
    pub conn_in_tx: [bool; MAX_CONNS],
    pub db_header: Option<DbHeader>,
    pub btree_pages: Vec<BTreePageDecoded>,
    pub wal: Option<WalFileDecoded>,
    pub wal_diff: Option<WalByteDiffSummary>,
    pub break_frame_diff: Option<FrameChecksumDiff>,
    pub shm: Option<ShmDecoded>,
    pub shm_locks: ShmLockSnapshot,
    pub isolation: SnapshotIsolationSummary,
    pub import_diagnostics: Option<ImportDiagnostics>,
    pub vfs_events: Vec<VfsEvent>,
    pub last_query: QueryResult,
    pub last_checkpoint: Option<CheckpointResult>,
    pub last_error: Option<String>,
    pub last_extended_rc: i32,
}

static LAST_CKPT: Mutex<Option<CheckpointResult>> = Mutex::new(None);
static WAL_BASELINE: Mutex<Option<Vec<u8>>> = Mutex::new(None);

fn clear_wal_baseline() {
    *WAL_BASELINE.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

fn capture_wal_baseline_if_absent() {
    let mut guard = WAL_BASELINE.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_some() {
        return;
    }
    let len = arena_len(ArenaFile::Wal) as usize;
    if len == 0 {
        return;
    }
    let mut buf = Vec::new();
    if buf.try_reserve_exact(len).is_err() {
        return;
    }
    buf.resize(len, 0);
    if arena_read_into(ArenaFile::Wal, 0, &mut buf).is_ok() {
        *guard = Some(buf);
    }
}

fn c_last_error() -> String {
    let mut len = 0usize;
    let ptr = unsafe { anatomist_c_last_error(&mut len) };
    if ptr.is_null() || len == 0 {
        return String::new();
    }
    let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
    String::from_utf8_lossy(slice).into_owned()
}

fn c_last_query() -> Result<QueryResult, String> {
    let mut len = 0usize;
    let ptr = unsafe { anatomist_c_last_query_json(&mut len) };
    if ptr.is_null() || len == 0 {
        return Ok(QueryResult::default());
    }
    let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
    serde_json::from_slice(slice).map_err(|e| format!("failed to parse query result JSON: {e}"))
}

pub fn init_engine(page_size: u32) -> Result<(), String> {
    *LAST_CKPT.lock().unwrap_or_else(|e| e.into_inner()) = None;
    clear_wal_baseline();
    let rc = unsafe { anatomist_c_init(page_size) };
    if rc == SQLITE_OK {
        Ok(())
    } else {
        Err(format!("anatomist_init failed ({rc}): {}", c_last_error()))
    }
}

pub fn exec_sql(conn_slot: u8, sql: &str) -> Result<QueryResult, String> {
    if sql.as_bytes().contains(&0) {
        return Err("SQL contains embedded NUL byte".to_string());
    }
    let wal_len_before = arena_len(ArenaFile::Wal);
    let mut mx_before = 0u32;
    let mut nb_before = 0u32;
    let mut rm_before = [0u32; 5];
    let _ = unsafe {
        anatomist_c_shm_live_marks(&mut mx_before, &mut nb_before, rm_before.as_mut_ptr(), 5)
    };
    let rc = unsafe { anatomist_c_exec_sql(conn_slot, sql.as_ptr(), sql.len()) };
    let wal_len_after = arena_len(ArenaFile::Wal);
    let mut mx_after = 0u32;
    let mut nb_after = 0u32;
    let mut rm_after = [0u32; 5];
    let _ = unsafe {
        anatomist_c_shm_live_marks(&mut mx_after, &mut nb_after, rm_after.as_mut_ptr(), 5)
    };
    if rc == SQLITE_OK && (wal_len_after != wal_len_before || mx_after != mx_before) {
        clear_wal_baseline();
    }
    if rc == SQLITE_OK {
        c_last_query()
    } else {
        Err(format!("SQL error ({rc}): {}", c_last_error()))
    }
}

pub fn close_conn(conn_slot: u8) -> Result<(), String> {
    let rc = unsafe { anatomist_c_close_conn(conn_slot) };
    if rc == SQLITE_OK {
        Ok(())
    } else {
        Err(format!("close_conn failed ({rc}): {}", c_last_error()))
    }
}

fn decode_lock_mask(mask: u8) -> Vec<String> {
    let mut out = Vec::new();
    for (idx, &name) in SHM_LOCK_NAMES.iter().enumerate() {
        if (mask & (1u8 << idx)) != 0 {
            out.push(name.to_string());
        }
    }
    out
}

fn live_n_backfill() -> u32 {
    let mut mx = 0u32;
    let mut nb = 0u32;
    let mut rm = [0u32; 5];
    let mapped = unsafe { anatomist_c_shm_live_marks(&mut mx, &mut nb, rm.as_mut_ptr(), 5) } == 1;
    if mapped {
        nb
    } else {
        0
    }
}

pub fn checkpoint_on(conn_slot: u8, mode: CheckpointMode) -> Result<CheckpointResult, String> {
    if (conn_slot as usize) >= MAX_CONNS {
        return Err(format!("invalid connection slot {conn_slot}"));
    }
    let wal_len_before = arena_len(ArenaFile::Wal) as usize;
    let n_backfill_before = live_n_backfill();
    let mut log_frames = -1i32;
    let mut ckpt_frames = -1i32;
    let rc = unsafe {
        anatomist_c_checkpoint_on(conn_slot, mode as u8, &mut log_frames, &mut ckpt_frames)
    };
    if rc != SQLITE_OK && rc != SQLITE_BUSY && rc != SQLITE_LOCKED {
        return Err(format!("checkpoint error ({rc}): {}", c_last_error()));
    }
    if rc != SQLITE_LOCKED {
        clear_wal_baseline();
    }
    let wal_len_after = arena_len(ArenaFile::Wal) as usize;
    let n_backfill_after = live_n_backfill();
    let mut stats = RawCkptStats::default();
    unsafe { anatomist_c_last_ckpt_stats(&mut stats) };

    let res = CheckpointResult {
        mode,
        conn_slot,
        rc,
        busy: rc == SQLITE_BUSY,
        locked: rc == SQLITE_LOCKED,
        frames_available: log_frames >= 0 && ckpt_frames >= 0,
        log_frames,
        checkpointed_frames: ckpt_frames,
        wal_len_before,
        wal_len_after,
        n_backfill_before,
        n_backfill_after,
        main_pages_written: stats.main_pages_written,
        wal_truncated: stats.wal_truncated != 0,
        locks_acquired: decode_lock_mask(stats.locks_ok_mask),
        locks_busy: decode_lock_mask(stats.locks_busy_mask),
    };
    *LAST_CKPT.lock().unwrap_or_else(|e| e.into_inner()) = Some(res.clone());
    Ok(res)
}

pub fn checkpoint(mode: CheckpointMode) -> Result<CheckpointResult, String> {
    checkpoint_on(0, mode)
}

pub fn corrupt_byte(file: ArenaFile, offset: u32, val: u8) -> Result<(), String> {
    if file == ArenaFile::Wal {
        capture_wal_baseline_if_absent();
    }
    let rc = unsafe { anatomist_c_corrupt_byte(file as u8, offset, val) };
    if rc == SQLITE_OK {
        Ok(())
    } else {
        Err(format!("corrupt_byte failed ({rc}): {}", c_last_error()))
    }
}

pub fn inject_fault(
    kind: FaultKind,
    frame_index: u32,
    param1: u32,
    param2: u32,
) -> Result<(), String> {
    capture_wal_baseline_if_absent();
    let rc = unsafe { anatomist_c_inject_fault(kind as u8, frame_index, param1, param2) };
    if rc == SQLITE_OK {
        Ok(())
    } else {
        Err(format!("inject_fault failed ({rc}): {}", c_last_error()))
    }
}

pub fn frame_checksum_diff(frame_index: u32) -> Option<FrameChecksumDiff> {
    let wal_bytes = read_arena(ArenaFile::Wal);
    let baseline = WAL_BASELINE.lock().unwrap_or_else(|e| e.into_inner());
    compute_frame_checksum_diff(&wal_bytes, frame_index, baseline.as_deref())
}

pub fn truncate_wal(new_len: u32) -> Result<(), String> {
    capture_wal_baseline_if_absent();
    let rc = unsafe { anatomist_c_truncate_wal(new_len) };
    if rc == SQLITE_OK {
        Ok(())
    } else {
        Err(format!("truncate_wal failed ({rc}): {}", c_last_error()))
    }
}

pub fn simulate_power_cut(drop_unsynced_tail_frames: u32) -> Result<(), String> {
    let rc = unsafe { anatomist_c_power_cut(drop_unsynced_tail_frames) };
    if rc == SQLITE_OK {
        clear_wal_baseline();
        Ok(())
    } else {
        Err(format!("power_cut failed ({rc}): {}", c_last_error()))
    }
}

pub fn import_arena(
    db_bytes: &[u8],
    wal_bytes: &[u8],
    recover_now: bool,
) -> Result<ImportOutcome, String> {
    let db_len = u32::try_from(db_bytes.len()).map_err(|_| "main.db exceeds u32".to_string())?;
    let wal_len = u32::try_from(wal_bytes.len()).map_err(|_| "-wal exceeds u32".to_string())?;
    let wal_ptr = if wal_bytes.is_empty() {
        std::ptr::null()
    } else {
        wal_bytes.as_ptr()
    };
    let rc = unsafe {
        anatomist_c_load_arena(
            db_bytes.as_ptr(),
            db_len,
            wal_ptr,
            wal_len,
            u8::from(recover_now),
        )
    };
    if rc == SQLITE_OK || rc == ANATOMIST_IMPORT_RECOVERY_FAILED {
        // Phase 2 swapped the live arena: always clear stale prior-arena checkpoint & WAL diff state.
        clear_wal_baseline();
        *LAST_CKPT.lock().unwrap_or_else(|e| e.into_inner()) = None;
        if rc == SQLITE_OK {
            Ok(ImportOutcome::Loaded)
        } else {
            Ok(ImportOutcome::RecoveryFailed)
        }
    } else {
        // Phase 1 pre-swap rejection: prior arena, LAST_CKPT, and WAL_BASELINE remain intact.
        Err(format!("import_arena failed ({rc}): {}", c_last_error()))
    }
}

pub fn memory_used() -> i64 {
    unsafe { anatomist_c_memory_used() }
}

pub fn arena_len(file: ArenaFile) -> u32 {
    unsafe { anatomist_c_arena_len(file as u8) }
}

pub fn arena_read_into(file: ArenaFile, offset: u32, dst: &mut [u8]) -> Result<(), String> {
    if dst.is_empty() {
        return Ok(());
    }
    let len = u32::try_from(dst.len()).map_err(|_| "read length exceeds u32".to_string())?;
    let rc = unsafe { anatomist_c_arena_read(file as u8, offset, dst.as_mut_ptr(), len) };
    if rc == SQLITE_OK {
        Ok(())
    } else {
        Err(format!("arena_read failed ({rc})"))
    }
}

pub fn try_read_arena(file: ArenaFile) -> Result<Vec<u8>, String> {
    let len = arena_len(file) as usize;
    if len == 0 {
        return Ok(Vec::new());
    }
    let mut buf = Vec::new();
    buf.try_reserve_exact(len)
        .map_err(|_| format!("out of linear memory reading arena ({len} B)"))?;
    buf.resize(len, 0);
    arena_read_into(file, 0, &mut buf)?;
    Ok(buf)
}

pub fn read_arena(file: ArenaFile) -> Vec<u8> {
    try_read_arena(file).unwrap_or_default()
}

pub fn snapshot() -> Result<EngineSnapshot, String> {
    // R5: Read and decode each arena file sequentially, dropping each buffer before reading
    // the next, cutting peak snapshot scratch memory from 8+ MiB to <= 4 MiB.
    let (main_db_len, db_header, btree_pages) = {
        let main_bytes = try_read_arena(ArenaFile::MainDb)?;
        let len = main_bytes.len();
        let db_header = decode_db_header(&main_bytes).ok();
        let mut btree_pages = Vec::new();
        if let Some(ref hdr) = db_header {
            let total_pages = (len / hdr.page_size as usize).min(16);
            for pg in 1..=total_pages {
                if let Ok(decoded) = decode_btree_page_in_image(
                    &main_bytes,
                    pg as u32,
                    hdr.page_size,
                    hdr.reserved_space,
                ) {
                    btree_pages.push(decoded);
                }
            }
        }
        (len, db_header, btree_pages)
    };

    let (wal_len, wal, wal_diff, break_frame_diff) = {
        let wal_bytes = try_read_arena(ArenaFile::Wal)?;
        let len = wal_bytes.len();
        let wal = decode_wal(&wal_bytes).ok();
        let (wal_diff, break_frame_diff) = {
            let base_guard = WAL_BASELINE.lock().unwrap_or_else(|e| e.into_inner());
            let base = base_guard.as_deref();
            let wdiff = base.and_then(|b| {
                let d = diff_wal_bytes(b, &wal_bytes);
                if d.changed_bytes > 0 {
                    Some(d)
                } else {
                    None
                }
            });
            let bdiff = wal
                .as_ref()
                .and_then(|w| w.first_invalid_frame)
                .filter(|&idx| idx >= 1)
                .and_then(|idx| compute_frame_checksum_diff(&wal_bytes, idx, base));
            (wdiff, bdiff)
        };
        (len, wal, wal_diff, break_frame_diff)
    };

    let (shm_len, shm) = {
        let shm_bytes = try_read_arena(ArenaFile::Shm)?;
        let len = shm_bytes.len();
        let shm = decode_shm(&shm_bytes).ok();
        (len, shm)
    };

    let mut shared = [0u32; SQLITE_SHM_NLOCK];
    let mut excl = [-1i8; SQLITE_SHM_NLOCK];
    let _ = unsafe {
        anatomist_c_shm_locks(
            shared.as_mut_ptr(),
            excl.as_mut_ptr(),
            SQLITE_SHM_NLOCK as u32,
        )
    };
    let mut handle_owners = [-1i8; MAX_HANDLES];
    let _ = unsafe { anatomist_c_handle_owners(handle_owners.as_mut_ptr(), MAX_HANDLES as u32) };

    let mut shared_conn_slots: [Vec<u8>; SQLITE_SHM_NLOCK] = std::array::from_fn(|_| Vec::new());
    let mut excl_conn_slot: [Option<u8>; SQLITE_SHM_NLOCK] = [None; SQLITE_SHM_NLOCK];
    for lk in 0..SQLITE_SHM_NLOCK {
        for (h, &owner) in handle_owners.iter().enumerate() {
            if (shared[lk] & (1u32 << h)) != 0 && owner >= 0 && (owner as usize) < MAX_CONNS {
                shared_conn_slots[lk].push(owner as u8);
            }
        }
        shared_conn_slots[lk].sort_unstable();
        shared_conn_slots[lk].dedup();

        if excl[lk] >= 0 && (excl[lk] as usize) < MAX_HANDLES {
            let owner = handle_owners[excl[lk] as usize];
            if owner >= 0 && (owner as usize) < MAX_CONNS {
                excl_conn_slot[lk] = Some(owner as u8);
            }
        }
    }

    let mut mx_frame = 0u32;
    let mut n_backfill = 0u32;
    let mut read_marks = [
        0u32,
        READMARK_NOT_USED,
        READMARK_NOT_USED,
        READMARK_NOT_USED,
        READMARK_NOT_USED,
    ];
    let shm_mapped = unsafe {
        anatomist_c_shm_live_marks(&mut mx_frame, &mut n_backfill, read_marks.as_mut_ptr(), 5)
    } == 1;

    let page_size = wal
        .as_ref()
        .map(|w| w.header.page_size as usize)
        .or_else(|| shm.as_ref().map(|s| s.header_0.page_size as usize))
        .or_else(|| db_header.as_ref().map(|d| d.page_size as usize))
        .unwrap_or(4096);

    let mut mx_safe_frame = if shm_mapped { mx_frame } else { 0 };
    let read_mark_slots: [ReadMarkSlotDetail; 5] = std::array::from_fn(|slot| {
        let lock_idx = 3 + slot;
        let holder_conns = shared_conn_slots[lock_idx].clone();
        let held = !holder_conns.is_empty();
        let raw_mark = read_marks[slot];
        let unused = !shm_mapped || (slot >= 1 && raw_mark == READMARK_NOT_USED);
        let mark_frame = if !shm_mapped || raw_mark == READMARK_NOT_USED {
            None
        } else {
            Some(raw_mark)
        };
        let (blocks_backfill, blocks_truncate, blocks_truncate_indirect) = if !shm_mapped {
            (false, false, false)
        } else if slot == 0 {
            if held {
                mx_safe_frame = mx_safe_frame.min(n_backfill);
            }
            (
                held && n_backfill < mx_frame,
                false,
                held && n_backfill < mx_frame,
            )
        } else {
            let valid_mark = raw_mark != READMARK_NOT_USED;
            if held && valid_mark {
                mx_safe_frame = mx_safe_frame.min(raw_mark);
            }
            (held && valid_mark && raw_mark < mx_frame, held, false)
        };
        ReadMarkSlotDetail {
            slot: slot as u8,
            lock_name: format!("READ{slot}"),
            mark_frame,
            unused,
            holder_conns,
            excl_conn: excl_conn_slot[lock_idx],
            blocks_backfill,
            blocks_truncate,
            blocks_truncate_indirect,
        }
    });

    let starved_frames = if shm_mapped {
        mx_frame.saturating_sub(mx_safe_frame)
    } else {
        0
    };
    let starved_frame_bytes = (starved_frames as usize).saturating_mul(24 + page_size);
    let any_blocks_truncate = read_mark_slots
        .iter()
        .any(|s| s.blocks_truncate || s.blocks_truncate_indirect);
    let wal_unreclaimable_bytes = if wal_len == 0 || !any_blocks_truncate {
        0
    } else {
        wal_len
    };

    let conn_in_tx: [bool; MAX_CONNS] =
        std::array::from_fn(|slot| unsafe { anatomist_c_conn_in_tx(slot as u8) != 0 });
    let mut readers = Vec::with_capacity(MAX_CONNS);
    for (slot, &in_tx) in conn_in_tx.iter().enumerate() {
        let slot_u8 = slot as u8;
        let is_open = unsafe { anatomist_c_conn_is_open(slot_u8) != 0 };
        let shm_busy_probes = unsafe { anatomist_c_conn_shm_busy_probes(slot_u8) };
        let read_mark_slot = read_mark_slots
            .iter()
            .find(|rm| rm.holder_conns.contains(&slot_u8))
            .map(|rm| rm.slot);
        let read_mark_frame = read_mark_slot.and_then(|s| read_mark_slots[s as usize].mark_frame);
        let mut snap_frame_val = 0u32;
        let snapshot_frame = if read_mark_slot.is_some()
            && unsafe { anatomist_c_conn_snapshot_frame(slot_u8, &mut snap_frame_val) != 0 }
        {
            Some(snap_frame_val)
        } else {
            None
        };
        readers.push(ReaderSlotSnapshot {
            conn_slot: slot_u8,
            is_open,
            in_tx,
            read_mark_slot,
            read_mark_frame,
            snapshot_frame,
            shm_busy_probes,
        });
    }
    let isolation = SnapshotIsolationSummary {
        mx_frame: if shm_mapped { mx_frame } else { 0 },
        n_backfill: if shm_mapped { n_backfill } else { 0 },
        mx_safe_frame,
        starved_frames,
        starved_frame_bytes,
        wal_unreclaimable_bytes,
        read_mark_slots,
        readers,
    };

    let ev_count = unsafe { anatomist_c_event_count() };
    let mut vfs_events = Vec::with_capacity(ev_count as usize);
    for idx in 0..ev_count {
        let ptr = unsafe { anatomist_c_event_at(idx) };
        if !ptr.is_null() {
            let raw = unsafe { &*ptr };
            let nul_pos = raw.op.iter().position(|&b| b == 0).unwrap_or(raw.op.len());
            let op = CStr::from_bytes_with_nul(&raw.op[..=nul_pos.min(raw.op.len() - 1)])
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|_| String::from_utf8_lossy(&raw.op[..nul_pos]).into_owned());
            vfs_events.push(VfsEvent {
                seq: raw.seq,
                conn_slot: raw.conn_slot,
                file_kind: raw.file_kind,
                rc: raw.rc,
                offset: raw.offset,
                length: raw.length,
                detail: raw.detail,
                op,
            });
        }
    }

    let err_str = c_last_error();
    let last_extended_rc = unsafe { anatomist_c_last_extended_rc() };

    let mut import_active = 0u8;
    let mut import_recovered = 0u8;
    unsafe { anatomist_c_import_flags(&mut import_active, &mut import_recovered) };
    let import_diagnostics = if import_active != 0 {
        let mut qc_ok_raw = 0i32;
        let mut qc_msg_ptr: *const u8 = std::ptr::null();
        let mut qc_msg_len = 0usize;
        let qc_ran = unsafe {
            anatomist_c_quick_check_status(&mut qc_ok_raw, &mut qc_msg_ptr, &mut qc_msg_len)
        } != 0;
        let (quick_check_ok, quick_check_message) = if qc_ran {
            let msg = if !qc_msg_ptr.is_null() && qc_msg_len > 0 {
                let slice = unsafe { std::slice::from_raw_parts(qc_msg_ptr, qc_msg_len) };
                Some(String::from_utf8_lossy(slice).into_owned())
            } else {
                None
            };
            (Some(qc_ok_raw != 0), msg)
        } else {
            (None, None)
        };
        let mut rec_err_len = 0usize;
        let rec_err_ptr = unsafe { anatomist_c_import_recovery_error(&mut rec_err_len) };
        let recovery_error = if !rec_err_ptr.is_null() && rec_err_len > 0 {
            let slice = unsafe { std::slice::from_raw_parts(rec_err_ptr, rec_err_len) };
            Some(String::from_utf8_lossy(slice).into_owned())
        } else {
            None
        };
        let (db_pg, wv, rv) = db_header
            .as_ref()
            .map(|h| (h.page_size, h.write_version, h.read_version))
            .unwrap_or((page_size as u32, 0, 0));
        let wal_mode_header = wv == 2 && rv == 2;
        let mut warnings = Vec::new();
        if !wal_mode_header {
            warnings.push(format!(
                "main.db header is not WAL mode (write_version={wv}, read_version={rv})"
            ));
        }
        if let Some(ref w) = wal {
            if w.header.page_size != db_pg {
                warnings.push(format!(
                    "WAL header page_size ({}) differs from main.db page_size ({db_pg})",
                    w.header.page_size
                ));
            }
            if let Some(bad) = w.first_invalid_frame {
                warnings.push(format!(
                    "WAL contains invalid/stale frame starting at Frame {bad}"
                ));
            }
        } else if wal_len > 0 {
            warnings.push(
                "Imported -wal could not be decoded as a valid SQLite WAL header".to_string(),
            );
        }
        if quick_check_ok == Some(false) {
            warnings.push(format!(
                "PRAGMA quick_check(1) reported issue: {}",
                quick_check_message.as_deref().unwrap_or("unknown")
            ));
        }
        Some(ImportDiagnostics {
            page_size: db_pg,
            main_db_len,
            wal_len,
            db_write_version: wv,
            db_read_version: rv,
            wal_mode_header,
            recovered: import_recovered != 0,
            quick_check_ok,
            quick_check_message,
            recovery_error,
            warnings,
        })
    } else {
        None
    };

    Ok(EngineSnapshot {
        main_db_len,
        wal_len,
        shm_len,
        conn_in_tx,
        db_header,
        btree_pages,
        wal,
        wal_diff,
        break_frame_diff,
        shm,
        shm_locks: ShmLockSnapshot {
            shared_holders: shared,
            excl_holder: excl,
            shared_conn_slots,
            excl_conn_slot,
        },
        isolation,
        import_diagnostics,
        vfs_events,
        last_query: c_last_query()?,
        last_checkpoint: LAST_CKPT.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        last_error: if err_str.is_empty() {
            None
        } else {
            Some(err_str)
        },
        last_extended_rc,
    })
}
