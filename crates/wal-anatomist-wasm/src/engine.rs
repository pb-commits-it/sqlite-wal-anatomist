//! Safe Rust bridge to the C SQLite 3.49.2 + `anatomist_vfs` runtime.

#![allow(unsafe_code)]

use crate::btree::{decode_btree_page_in_image, decode_db_header, BTreePageDecoded, DbHeader};
use crate::shm::{decode_shm, ShmDecoded};
use crate::wal::{decode_wal, WalFileDecoded};
use crate::ArenaFile;
use serde::{Deserialize, Serialize};
use std::ffi::CStr;
use std::sync::Mutex;

const SQLITE_OK: i32 = 0;
const SQLITE_BUSY: i32 = 5;
const SQLITE_SHM_NLOCK: usize = 8;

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
    fn anatomist_c_checkpoint(mode: u8, out_log: *mut i32, out_ckpt: *mut i32) -> i32;
    fn anatomist_c_corrupt_byte(file_kind: u8, offset: u32, val: u8) -> i32;
    fn anatomist_c_truncate_wal(new_len: u32) -> i32;
    fn anatomist_c_power_cut(drop_unsynced_tail_frames: u32) -> i32;
    fn anatomist_c_arena_len(file_kind: u8) -> u32;
    fn anatomist_c_arena_read(file_kind: u8, offset: u32, dst: *mut u8, len: u32) -> i32;
    fn anatomist_c_event_count() -> u32;
    fn anatomist_c_event_at(idx: u32) -> *const RawVfsEvent;
    fn anatomist_c_shm_locks(out_shared: *mut u16, out_excl: *mut i8);
    fn anatomist_c_last_query_json(out_len: *mut usize) -> *const u8;
    fn anatomist_c_last_error(out_len: *mut usize) -> *const u8;
    fn anatomist_c_conn_in_tx(conn_slot: u8) -> i32;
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
    pub rc: i32,
    pub busy: bool,
    pub log_frames: i32,
    pub checkpointed_frames: i32,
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
    pub shared_holders: [u16; SQLITE_SHM_NLOCK],
    pub excl_holder: [i8; SQLITE_SHM_NLOCK],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineSnapshot {
    pub main_db_len: usize,
    pub wal_len: usize,
    pub shm_len: usize,
    pub conn_in_tx: [bool; 3],
    pub db_header: Option<DbHeader>,
    pub btree_pages: Vec<BTreePageDecoded>,
    pub wal: Option<WalFileDecoded>,
    pub shm: Option<ShmDecoded>,
    pub shm_locks: ShmLockSnapshot,
    pub vfs_events: Vec<VfsEvent>,
    pub last_query: QueryResult,
    pub last_checkpoint: Option<CheckpointResult>,
    pub last_error: Option<String>,
}

static LAST_CKPT: Mutex<Option<CheckpointResult>> = Mutex::new(None);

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
    let rc = unsafe { anatomist_c_exec_sql(conn_slot, sql.as_ptr(), sql.len()) };
    if rc == SQLITE_OK {
        c_last_query()
    } else {
        Err(format!("SQL error ({rc}): {}", c_last_error()))
    }
}

pub fn checkpoint(mode: CheckpointMode) -> Result<CheckpointResult, String> {
    let mut log_frames = 0i32;
    let mut ckpt_frames = 0i32;
    let rc = unsafe { anatomist_c_checkpoint(mode as u8, &mut log_frames, &mut ckpt_frames) };
    if rc != SQLITE_OK && rc != SQLITE_BUSY {
        return Err(format!("checkpoint error ({rc}): {}", c_last_error()));
    }
    let res = CheckpointResult {
        mode,
        rc,
        busy: rc == SQLITE_BUSY,
        log_frames,
        checkpointed_frames: ckpt_frames,
    };
    *LAST_CKPT.lock().unwrap_or_else(|e| e.into_inner()) = Some(res.clone());
    Ok(res)
}

pub fn corrupt_byte(file: ArenaFile, offset: u32, val: u8) -> Result<(), String> {
    let rc = unsafe { anatomist_c_corrupt_byte(file as u8, offset, val) };
    if rc == SQLITE_OK {
        Ok(())
    } else {
        Err(format!("corrupt_byte failed ({rc}): {}", c_last_error()))
    }
}

pub fn truncate_wal(new_len: u32) -> Result<(), String> {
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
        Ok(())
    } else {
        Err(format!("power_cut failed ({rc}): {}", c_last_error()))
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

pub fn read_arena(file: ArenaFile) -> Vec<u8> {
    let len = arena_len(file);
    if len == 0 {
        return Vec::new();
    }
    let mut buf = vec![0u8; len as usize];
    if arena_read_into(file, 0, &mut buf).is_err() {
        return Vec::new();
    }
    buf
}

pub fn snapshot() -> Result<EngineSnapshot, String> {
    let main_bytes = read_arena(ArenaFile::MainDb);
    let wal_bytes = read_arena(ArenaFile::Wal);
    let shm_bytes = read_arena(ArenaFile::Shm);

    let db_header = decode_db_header(&main_bytes).ok();
    let mut btree_pages = Vec::new();
    if let Some(ref hdr) = db_header {
        let total_pages = (main_bytes.len() / hdr.page_size as usize).min(16);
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
    let wal = decode_wal(&wal_bytes).ok();
    let shm = decode_shm(&shm_bytes).ok();

    let mut shared = [0u16; SQLITE_SHM_NLOCK];
    let mut excl = [-1i8; SQLITE_SHM_NLOCK];
    unsafe { anatomist_c_shm_locks(shared.as_mut_ptr(), excl.as_mut_ptr()) };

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
    let conn_in_tx = unsafe {
        [
            anatomist_c_conn_in_tx(0) != 0,
            anatomist_c_conn_in_tx(1) != 0,
            anatomist_c_conn_in_tx(2) != 0,
        ]
    };

    Ok(EngineSnapshot {
        main_db_len: main_bytes.len(),
        wal_len: wal_bytes.len(),
        shm_len: shm_bytes.len(),
        conn_in_tx,
        db_header,
        btree_pages,
        wal,
        shm,
        shm_locks: ShmLockSnapshot {
            shared_holders: shared,
            excl_holder: excl,
        },
        vfs_events,
        last_query: c_last_query()?,
        last_checkpoint: LAST_CKPT.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        last_error: if err_str.is_empty() {
            None
        } else {
            Some(err_str)
        },
    })
}
