//! Exported C/WASM ABI surface for browser and Node.js hosts.
//!
//! Safety contract for callers: pointers returned by `anatomist_snapshot_json_ptr()`
//! point into an internal buffer and are invalidated by any subsequent export call
//! or WASM `memory.grow`.

#![allow(unsafe_code)]

use crate::engine::{
    arena_len, arena_read_into, checkpoint, checkpoint_on, close_conn, corrupt_byte, exec_sql,
    frame_checksum_diff, import_arena, init_engine, inject_fault, simulate_power_cut, snapshot,
    truncate_wal, CheckpointMode, FaultKind, ImportOutcome, MAX_CONNS,
};
use crate::ArenaFile;
use std::alloc::{alloc_zeroed, dealloc, Layout};
use std::cell::RefCell;

/// Maximum single linear-memory allocation (matches the 4 MiB arena cap).
const MAX_ALLOC_BYTES: usize = 4 * 1024 * 1024;
const ERR_INVALID_ARG: i32 = -1;
const ERR_EXEC: i32 = -2;
const ERR_BUSY: i32 = 5;
const ERR_LOCKED: i32 = 6;
/// Distinct positive return code when Phase 2 swapped the arena but post-swap SQLite recovery failed.
const ERR_IMPORT_RECOVERY_FAILED: i32 = 200;

thread_local! {
    static SNAPSHOT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    static DIFF_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn refresh_snapshot() {
    let json = snapshot()
        .and_then(|s| serde_json::to_vec(&s).map_err(|e| e.to_string()))
        .unwrap_or_else(|e| serde_json::json!({ "error": e }).to_string().into_bytes());
    SNAPSHOT_BUF.with(|buf| {
        *buf.borrow_mut() = json;
    });
}

#[no_mangle]
pub extern "C" fn anatomist_alloc(len: usize) -> *mut u8 {
    if len == 0 || len > MAX_ALLOC_BYTES {
        return std::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return std::ptr::null_mut();
    };
    unsafe { alloc_zeroed(layout) }
}

/// # Safety
/// `ptr` must have been allocated by [`anatomist_alloc`] with the same `len`.
#[no_mangle]
pub unsafe extern "C" fn anatomist_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 || len > MAX_ALLOC_BYTES {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 1) {
        unsafe { dealloc(ptr, layout) };
    }
}

#[no_mangle]
pub extern "C" fn anatomist_init(page_size: u32) -> i32 {
    let res = init_engine(page_size);
    refresh_snapshot();
    if res.is_ok() {
        0
    } else {
        ERR_EXEC
    }
}

/// # Safety
/// `sql_ptr` must point to `sql_len` valid readable bytes in WASM linear memory.
#[no_mangle]
pub unsafe extern "C" fn anatomist_exec_sql(
    conn_slot: u8,
    sql_ptr: *const u8,
    sql_len: usize,
) -> i32 {
    if sql_ptr.is_null() || sql_len == 0 || sql_len > 65536 {
        return ERR_INVALID_ARG;
    }
    // Copy host buffer into owned Rust memory before C mutates linear memory.
    let owned = unsafe { std::slice::from_raw_parts(sql_ptr, sql_len) }.to_vec();
    let Ok(sql) = String::from_utf8(owned) else {
        return ERR_INVALID_ARG;
    };
    let res = exec_sql(conn_slot, &sql);
    refresh_snapshot();
    if res.is_ok() {
        0
    } else {
        ERR_EXEC
    }
}

#[no_mangle]
pub extern "C" fn anatomist_close_conn(conn_slot: u8) -> i32 {
    let res = close_conn(conn_slot);
    refresh_snapshot();
    if res.is_ok() {
        0
    } else {
        ERR_EXEC
    }
}

#[no_mangle]
pub extern "C" fn anatomist_checkpoint(mode: u8) -> i32 {
    let Some(m) = CheckpointMode::from_u8(mode) else {
        return ERR_INVALID_ARG;
    };
    let res = checkpoint(m);
    refresh_snapshot();
    match res {
        Ok(r) if r.locked => ERR_LOCKED,
        Ok(r) if r.busy => ERR_BUSY,
        Ok(_) => 0,
        Err(_) => ERR_EXEC,
    }
}

#[no_mangle]
pub extern "C" fn anatomist_checkpoint_on(conn_slot: u8, mode: u8) -> i32 {
    if (conn_slot as usize) >= MAX_CONNS {
        return ERR_INVALID_ARG;
    }
    let Some(m) = CheckpointMode::from_u8(mode) else {
        return ERR_INVALID_ARG;
    };
    let res = checkpoint_on(conn_slot, m);
    refresh_snapshot();
    match res {
        Ok(r) if r.locked => ERR_LOCKED,
        Ok(r) if r.busy => ERR_BUSY,
        Ok(_) => 0,
        Err(_) => ERR_EXEC,
    }
}

#[no_mangle]
pub extern "C" fn anatomist_corrupt_byte(file: u8, offset: u32, val: u8) -> i32 {
    let Some(f) = ArenaFile::from_u8(file) else {
        return ERR_INVALID_ARG;
    };
    let res = corrupt_byte(f, offset, val);
    refresh_snapshot();
    if res.is_ok() {
        0
    } else {
        ERR_EXEC
    }
}

#[no_mangle]
pub extern "C" fn anatomist_inject_fault(
    fault_kind: u8,
    frame_index: u32,
    param1: u32,
    param2: u32,
) -> i32 {
    let Some(kind) = FaultKind::from_u8(fault_kind) else {
        return ERR_INVALID_ARG;
    };
    let res = inject_fault(kind, frame_index, param1, param2);
    refresh_snapshot();
    if res.is_ok() {
        0
    } else {
        ERR_EXEC
    }
}

#[no_mangle]
pub extern "C" fn anatomist_frame_diff_json(frame_index: u32) -> i32 {
    let Some(diff) = frame_checksum_diff(frame_index) else {
        DIFF_BUF.with(|buf| buf.borrow_mut().clear());
        return ERR_INVALID_ARG;
    };
    let Ok(bytes) = serde_json::to_vec(&diff) else {
        DIFF_BUF.with(|buf| buf.borrow_mut().clear());
        return ERR_EXEC;
    };
    DIFF_BUF.with(|buf| {
        *buf.borrow_mut() = bytes;
    });
    0
}

#[no_mangle]
pub extern "C" fn anatomist_frame_diff_ptr() -> *const u8 {
    DIFF_BUF.with(|buf| {
        let b = buf.borrow();
        if b.is_empty() {
            std::ptr::null()
        } else {
            b.as_ptr()
        }
    })
}

#[no_mangle]
pub extern "C" fn anatomist_frame_diff_len() -> usize {
    DIFF_BUF.with(|buf| buf.borrow().len())
}

#[no_mangle]
pub extern "C" fn anatomist_truncate_wal(new_len: u32) -> i32 {
    let res = truncate_wal(new_len);
    refresh_snapshot();
    if res.is_ok() {
        0
    } else {
        ERR_EXEC
    }
}

#[no_mangle]
pub extern "C" fn anatomist_simulate_power_cut(drop_tail_frames: u32) -> i32 {
    let res = simulate_power_cut(drop_tail_frames);
    refresh_snapshot();
    if res.is_ok() {
        0
    } else {
        ERR_EXEC
    }
}

/// # Safety
/// `db_ptr` must point to `db_len` readable bytes; when `wal_len > 0`, `wal_ptr` must point
/// to `wal_len` readable bytes. `(null, 0)` is safely mapped to `&[]` with zero UB (R5).
#[no_mangle]
pub unsafe extern "C" fn anatomist_import_arena(
    db_ptr: *const u8,
    db_len: usize,
    wal_ptr: *const u8,
    wal_len: usize,
    recover_now: u8,
) -> i32 {
    if db_ptr.is_null() || !(100..=MAX_ALLOC_BYTES).contains(&db_len) {
        return ERR_INVALID_ARG;
    }
    if wal_len > MAX_ALLOC_BYTES || (wal_len > 0 && wal_ptr.is_null()) {
        return ERR_INVALID_ARG;
    }
    // Release old snapshot/diff buffers before Phase 1 staging to stay inside <= 64 MiB budget.
    SNAPSHOT_BUF.with(|buf| {
        let mut b = buf.borrow_mut();
        b.clear();
        b.shrink_to_fit();
    });
    DIFF_BUF.with(|buf| {
        let mut b = buf.borrow_mut();
        b.clear();
        b.shrink_to_fit();
    });

    let db_slice: &[u8] = unsafe { std::slice::from_raw_parts(db_ptr, db_len) };
    let wal_slice: &[u8] = if wal_len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(wal_ptr, wal_len) }
    };
    let res = import_arena(db_slice, wal_slice, recover_now != 0);
    refresh_snapshot();
    match res {
        Ok(ImportOutcome::Loaded) => 0,
        Ok(ImportOutcome::RecoveryFailed) => ERR_IMPORT_RECOVERY_FAILED,
        Err(_) => ERR_EXEC,
    }
}

/// Returns pointer to the latest UTF-8 snapshot JSON.
/// Invalidated by any subsequent export call or WASM `memory.grow`.
#[no_mangle]
pub extern "C" fn anatomist_snapshot_json_ptr() -> *const u8 {
    SNAPSHOT_BUF.with(|buf| {
        let b = buf.borrow();
        if b.is_empty() {
            std::ptr::null()
        } else {
            b.as_ptr()
        }
    })
}

#[no_mangle]
pub extern "C" fn anatomist_snapshot_json_len() -> usize {
    SNAPSHOT_BUF.with(|buf| buf.borrow().len())
}

#[no_mangle]
pub extern "C" fn anatomist_arena_len(file: u8) -> u32 {
    let Some(f) = ArenaFile::from_u8(file) else {
        return 0;
    };
    arena_len(f)
}

/// # Safety
/// `dst_ptr` must point to at least `len` writable bytes in WASM linear memory.
#[no_mangle]
pub unsafe extern "C" fn anatomist_arena_read(
    file: u8,
    offset: u32,
    dst_ptr: *mut u8,
    len: u32,
) -> i32 {
    let Some(f) = ArenaFile::from_u8(file) else {
        return ERR_INVALID_ARG;
    };
    if len == 0 {
        return 0;
    }
    if dst_ptr.is_null() || (len as usize) > MAX_ALLOC_BYTES {
        return ERR_INVALID_ARG;
    }
    let dst = unsafe { std::slice::from_raw_parts_mut(dst_ptr, len as usize) };
    if arena_read_into(f, offset, dst).is_ok() {
        0
    } else {
        ERR_INVALID_ARG
    }
}
