//! Exported C/WASM ABI surface for browser and Node.js hosts.

#![allow(unsafe_code)]

use crate::engine::{
    checkpoint, corrupt_byte, exec_sql, init_engine, read_arena, simulate_power_cut, snapshot,
    truncate_wal, CheckpointMode,
};
use crate::ArenaFile;
use std::alloc::{alloc, dealloc, Layout};
use std::cell::RefCell;

const MAX_ALLOC_BYTES: usize = 1024 * 1024;
const ERR_INVALID_ARG: i32 = -1;
const ERR_EXEC: i32 = -2;
const ERR_BUSY: i32 = 5;

thread_local! {
    static SNAPSHOT_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn refresh_snapshot() {
    let json = snapshot()
        .and_then(|s| serde_json::to_vec(&s).map_err(|e| e.to_string()))
        .unwrap_or_else(|e| format!("{{\"error\":\"{}\"}}", e.replace('"', "'")).into_bytes());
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
    unsafe { alloc(layout) }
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
/// `sql_ptr` must point to `sql_len` valid UTF-8 bytes in WASM linear memory.
#[no_mangle]
pub unsafe extern "C" fn anatomist_exec_sql(
    conn_slot: u8,
    sql_ptr: *const u8,
    sql_len: usize,
) -> i32 {
    if sql_ptr.is_null() || sql_len == 0 || sql_len > 65536 {
        return ERR_INVALID_ARG;
    }
    let bytes = unsafe { std::slice::from_raw_parts(sql_ptr, sql_len) };
    let Ok(sql) = std::str::from_utf8(bytes) else {
        return ERR_INVALID_ARG;
    };
    let res = exec_sql(conn_slot, sql);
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
pub extern "C" fn anatomist_simulate_power_cut(drop_unsynced_tail_frames: u32) -> i32 {
    let res = simulate_power_cut(drop_unsynced_tail_frames);
    refresh_snapshot();
    if res.is_ok() {
        0
    } else {
        ERR_EXEC
    }
}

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
    read_arena(f).len() as u32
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
    if dst_ptr.is_null() {
        return ERR_INVALID_ARG;
    }
    let data = read_arena(f);
    let Some(end) = (offset as usize).checked_add(len as usize) else {
        return ERR_INVALID_ARG;
    };
    let Some(slice) = data.get(offset as usize..end) else {
        return ERR_INVALID_ARG;
    };
    unsafe { std::ptr::copy_nonoverlapping(slice.as_ptr(), dst_ptr, len as usize) };
    0
}
