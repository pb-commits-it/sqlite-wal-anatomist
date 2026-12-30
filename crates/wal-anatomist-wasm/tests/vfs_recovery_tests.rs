use std::collections::HashMap;
use std::sync::Mutex;
use wal_anatomist_wasm::engine::{
    checkpoint, checkpoint_on, close_conn, corrupt_byte, exec_sql, frame_checksum_diff,
    import_arena, init_engine, inject_fault, memory_used, read_arena, simulate_power_cut, snapshot,
    truncate_wal, CheckpointMode, FaultKind, ImportOutcome,
};
use wal_anatomist_wasm::shm::READMARK_NOT_USED;
use wal_anatomist_wasm::wal::{FrameStatus, WalFileDecoded};
use wal_anatomist_wasm::ArenaFile;

static ENGINE_LOCK: Mutex<()> = Mutex::new(());

fn lock_engine() -> std::sync::MutexGuard<'static, ()> {
    ENGINE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn s(v: &str) -> Option<String> {
    Some(v.to_string())
}

#[test]
fn power_cut_recovers_committed_frame_1_and_rolls_back_corrupted_frame_2() {
    let _g = lock_engine();
    init_engine(4096).expect("init 4096B WAL engine");

    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT NOT NULL);",
    )
    .expect("create table");
    let _ = checkpoint(CheckpointMode::Truncate).expect("truncate schema ckpt");

    exec_sql(
        0,
        "BEGIN; INSERT INTO ledger VALUES (1, 'tx1-good'); COMMIT;",
    )
    .expect("commit tx1");
    let snap_after_tx1 = snapshot().expect("snapshot after tx1");
    let wal1 = snap_after_tx1.wal.expect("wal after tx1");
    let tx1_commit_idx = wal1.last_valid_commit_frame.expect("tx1 commit frame");
    assert!(tx1_commit_idx >= 1);

    exec_sql(
        0,
        "BEGIN; INSERT INTO ledger VALUES (2, 'tx2-corrupt'); COMMIT;",
    )
    .expect("commit tx2");
    let snap_after_tx2 = snapshot().expect("snapshot after tx2");
    let wal2 = snap_after_tx2.wal.expect("wal after tx2");
    assert!(wal2.frames.len() > tx1_commit_idx as usize);

    let target_frame = &wal2.frames[tx1_commit_idx as usize];
    let flip_offset = (target_frame.file_offset + 24 + 64) as u32;
    let raw_wal = read_arena(ArenaFile::Wal);
    let orig = raw_wal[flip_offset as usize];
    corrupt_byte(ArenaFile::Wal, flip_offset, orig ^ 0x01).expect("flip 1 bit");

    let pre_cut = snapshot().expect("snapshot after bit flip");
    let pre_wal = pre_cut.wal.expect("wal present");
    assert_eq!(
        pre_wal.frames[tx1_commit_idx as usize].status,
        FrameStatus::ChecksumMismatch
    );
    assert_eq!(pre_wal.first_invalid_frame, Some(tx1_commit_idx + 1));

    simulate_power_cut(0).expect("power cut and recover");

    let rows = exec_sql(0, "SELECT id, label FROM ledger ORDER BY id;")
        .expect("query surviving rows after recovery");
    assert_eq!(rows.rows, vec![vec![s("1"), s("tx1-good")]]);

    let post_cut = snapshot().expect("snapshot after recovery");
    assert!(post_cut.vfs_events.iter().any(|e| e.op == "xShmLock"));
}

#[test]
fn pinned_reader_blocks_truncate_checkpoint_until_commit() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE kv (k INTEGER PRIMARY KEY, v TEXT NOT NULL);
         INSERT INTO kv VALUES (1, 'v1');",
    )
    .expect("seed table");
    let _ = checkpoint(CheckpointMode::Truncate).expect("initial truncate");

    let r0 = exec_sql(1, "BEGIN; SELECT count(*) FROM kv;").expect("conn B pin");
    assert_eq!(r0.rows, vec![vec![s("1")]]);

    exec_sql(0, "BEGIN; INSERT INTO kv VALUES (2, 'v2'); COMMIT;").expect("tx2");
    exec_sql(0, "BEGIN; INSERT INTO kv VALUES (3, 'v3'); COMMIT;").expect("tx3");

    let wal_before = read_arena(ArenaFile::Wal).len();
    assert!(wal_before > 32);

    let busy_res = checkpoint(CheckpointMode::Truncate).expect("checkpoint call returns struct");
    assert!(busy_res.busy || busy_res.checkpointed_frames < busy_res.log_frames);
    assert!(!read_arena(ArenaFile::Wal).is_empty());

    let r_pinned = exec_sql(1, "SELECT count(*) FROM kv;").expect("conn B still pinned");
    assert_eq!(r_pinned.rows, vec![vec![s("1")]]);

    exec_sql(1, "COMMIT;").expect("conn B commit");
    let ok_res = checkpoint(CheckpointMode::Truncate).expect("truncate after release");
    assert!(!ok_res.busy);
    assert_eq!(ok_res.log_frames, 0);
    assert_eq!(read_arena(ArenaFile::Wal).len(), 0);

    let r_final = exec_sql(1, "SELECT count(*) FROM kv;").expect("conn B sees all 3 rows");
    assert_eq!(r_final.rows, vec![vec![s("3")]]);
}

#[test]
fn enforces_bounds_authorizer_blobs_utf8_and_overflow_btree_cells() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");

    assert!(corrupt_byte(ArenaFile::Wal, 999_999, 0xff).is_err());
    assert!(exec_sql(9, "SELECT 1;").is_err());
    assert!(truncate_wal(100 * 1024 * 1024).is_err());
    assert!(exec_sql(0, "ATTACH DATABASE 'other.db' AS other;").is_err());

    // Regression: mutating pragmas are denied by authorizer; read-only pragmas allowed.
    for denied in [
        "PRAGMA journal_mode = DELETE;",
        "PRAGMA locking_mode = EXCLUSIVE;",
        "PRAGMA writable_schema = ON;",
        "PRAGMA wal_autocheckpoint = 10;",
        "PRAGMA cache_size = -2000000;",
    ] {
        assert!(
            exec_sql(0, denied).is_err(),
            "pragma must be denied: {denied}"
        );
    }
    let jm = exec_sql(0, "PRAGMA journal_mode;").expect("read-only journal_mode allowed");
    assert_eq!(jm.rows, vec![vec![s("wal")]]);

    // Regression: BLOBs, NULLs, and multibyte UTF-8 truncation produce valid JSON results.
    let res = exec_sql(
        0,
        "SELECT x'FF00CAFE', NULL, replace(hex(zeroblob(400)), '00', 'é');",
    )
    .expect("query with blob, null, and multibyte utf8");
    assert_eq!(res.rows.len(), 1);
    assert_eq!(res.rows[0][0], s("X'FF00CAFE'"));
    assert_eq!(res.rows[0][1], None);
    assert!(res.rows[0][2].as_deref().unwrap().starts_with("éé"));

    // Regression: >256 rows cleanly sets truncated=true with valid JSON.
    let many = exec_sql(
        0,
        "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n < 300) SELECT n FROM c;",
    )
    .expect("300 rows truncated cleanly");
    assert_eq!(many.rows.len(), 256);
    assert!(many.truncated);

    // Regression: B-tree leaf cell exceeding local payload computes exact overflow page.
    exec_sql(
        0,
        "CREATE TABLE big (id INTEGER PRIMARY KEY, body TEXT);
         INSERT INTO big VALUES (1, printf('%.*c', 6000, 'A'));
         INSERT INTO big VALUES (2, 'small');",
    )
    .expect("insert overflow row");
    let _ = checkpoint(CheckpointMode::Truncate).expect("flush big table to main.db");
    let snap = snapshot().expect("snapshot with overflow cell");
    let big_page = snap
        .btree_pages
        .iter()
        .find(|p| p.page_no >= 2 && p.cells.iter().any(|c| c.overflow_page.is_some()))
        .expect("B-tree decoder must report overflow_page for 6000B payload");
    let ov_cell = big_page.cells.iter().find(|c| c.rowid == Some(1)).unwrap();
    assert!(ov_cell.overflow_page.unwrap() >= 3);
    assert!(ov_cell.local_payload_size.unwrap() < 4096);

    // Infinite recursive CTE is interrupted by progress handler.
    let inf = exec_sql(
        0,
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt) SELECT sum(x) FROM cnt;",
    );
    assert!(inf.is_err());

    // Regression: MEMSTATUS is enabled so sqlite3_memory_used() tracks live heap
    // and hard_heap_limit64(32 MiB) rejects runaway allocations without crashing.
    assert!(
        memory_used() > 0,
        "SQLite MEMSTATUS accounting must be active for hard_heap_limit64 enforcement"
    );
    // 250-row ORDER BY over 200 KiB blobs (~50 MiB) must fail cleanly under heap/temp caps.
    let oom_order = exec_sql(
        0,
        "WITH RECURSIVE r(n, b) AS (\
           SELECT 1, randomblob(200000) \
           UNION ALL \
           SELECT n + 1, randomblob(200000) FROM r WHERE n < 250\
         ) SELECT count(*) FROM (SELECT b FROM r ORDER BY b);",
    )
    .expect_err("50 MiB ORDER BY randomblob query must fail cleanly under heap/temp caps");
    assert!(
        oom_order.contains("(7)")
            || oom_order.contains("(13)")
            || oom_order.to_lowercase().contains("out of memory")
            || oom_order.to_lowercase().contains("full"),
        "expected SQLITE_NOMEM (7) or SQLITE_FULL (13) from sorter cap, got: {oom_order}"
    );
    // A single-row query holding >32 MiB in live result registers hits SQLITE_NOMEM (7).
    let mut reg_oom = String::from("SELECT ");
    for i in 0..170 {
        if i > 0 {
            reg_oom.push_str(", ");
        }
        reg_oom.push_str("randomblob(220000)");
    }
    reg_oom.push(';');
    let nomem_err = exec_sql(0, &reg_oom).expect_err("37 MiB single-row blob query must hit NOMEM");
    assert!(
        nomem_err.contains("(7)") || nomem_err.to_lowercase().contains("out of memory"),
        "expected SQLITE_NOMEM (7), got: {nomem_err}"
    );
    // Engine remains healthy after NOMEM.
    let ok_after = exec_sql(0, "SELECT 42;").expect("engine recovers cleanly after NOMEM");
    assert_eq!(ok_after.rows, vec![vec![s("42")]]);

    let st = exec_sql(
        0,
        "SELECT name, count(*) FROM dbstat WHERE name='big' GROUP BY name;",
    )
    .expect("query dbstat vtab");
    assert_eq!(st.rows[0][0], s("big"));
}

#[test]
fn power_cut_drops_tail_frames_and_recovers_mid_frame_truncation() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(0, "CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT);").expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    exec_sql(0, "BEGIN; INSERT INTO items VALUES (1, 'keep'); COMMIT;").expect("tx1");
    exec_sql(0, "BEGIN; INSERT INTO items VALUES (2, 'drop'); COMMIT;").expect("tx2");

    simulate_power_cut(1).expect("power cut dropping 1 tail frame");
    let rows = exec_sql(0, "SELECT id, v FROM items ORDER BY id;").expect("select after drop");
    assert_eq!(rows.rows, vec![vec![s("1"), s("keep")]]);

    exec_sql(0, "BEGIN; INSERT INTO items VALUES (3, 'partial'); COMMIT;").expect("tx3");
    let wal_len = read_arena(ArenaFile::Wal).len();
    assert!(wal_len > 32 + 4120);
    truncate_wal((wal_len - 500) as u32).expect("truncate mid-frame");
    simulate_power_cut(0).expect("recover after mid-frame truncation");

    let rows2 = exec_sql(0, "SELECT id, v FROM items ORDER BY id;").expect("select after trunc");
    assert_eq!(rows2.rows, vec![vec![s("1"), s("keep")]]);
}

#[test]
fn multi_reader_snapshot_isolation_slot_sharing_and_stepped_backfill() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT NOT NULL);",
    )
    .expect("create ledger");
    let _ = checkpoint(CheckpointMode::Truncate).expect("truncate schema ckpt");

    // Pin R1..R4 at F1..F4, then commit F5 so all 4 dynamic read-mark slots are occupied behind mxFrame=5.
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'r1'); COMMIT;").expect("f1");
    assert_eq!(
        exec_sql(1, "BEGIN; SELECT count(*) FROM ledger;")
            .expect("pin R1")
            .rows,
        vec![vec![s("1")]]
    );
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'r2'); COMMIT;").expect("f2");
    assert_eq!(
        exec_sql(2, "BEGIN; SELECT count(*) FROM ledger;")
            .expect("pin R2")
            .rows,
        vec![vec![s("2")]]
    );
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'r3'); COMMIT;").expect("f3");
    assert_eq!(
        exec_sql(3, "BEGIN; SELECT count(*) FROM ledger;")
            .expect("pin R3")
            .rows,
        vec![vec![s("3")]]
    );
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (4, 'r4'); COMMIT;").expect("f4");
    assert_eq!(
        exec_sql(4, "BEGIN; SELECT count(*) FROM ledger;")
            .expect("pin R4")
            .rows,
        vec![vec![s("4")]]
    );
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (5, 'r5'); COMMIT;").expect("f5");

    // B1: R5 succeeds by sharing READ4 (mark F4) while observing snapshot F5 (5 rows).
    let r5_res = exec_sql(5, "BEGIN; SELECT count(*) FROM ledger;").expect("pin R5 shares READ4");
    assert_eq!(r5_res.rows, vec![vec![s("5")]]);

    // All 5 readers remain isolated at their exact snapshots.
    for (slot, expected) in [(1u8, "1"), (2, "2"), (3, "3"), (4, "4"), (5, "5")] {
        let q = exec_sql(slot, "SELECT count(*) FROM ledger;").expect("reader count");
        assert_eq!(q.rows, vec![vec![s(expected)]], "slot {slot} row count");
    }

    let snap = snapshot().expect("snapshot after R5 pin");
    let shm = snap.shm.as_ref().expect("shm mapped");
    let iso = &snap.isolation;

    // Cross-check anatomist_c_shm_live_marks() against pure-Rust decode_shm().
    assert_eq!(iso.mx_frame, shm.header_0.mx_frame);
    assert_eq!(iso.n_backfill, shm.ckpt_info.n_backfill);
    for (idx, detail) in iso.read_mark_slots.iter().enumerate() {
        let raw_mark = shm.ckpt_info.read_marks[idx];
        let expected_mark = if raw_mark == READMARK_NOT_USED {
            None
        } else {
            Some(raw_mark)
        };
        assert_eq!(detail.mark_frame, expected_mark, "slot {idx} mark parity");
    }

    assert_eq!(iso.mx_frame, 5);
    assert_eq!(iso.n_backfill, 0);
    assert_eq!(iso.mx_safe_frame, 1);
    assert_eq!(iso.starved_frames, 4);
    assert_eq!(iso.starved_frame_bytes, 4 * (24 + 4096));
    assert_eq!(iso.wal_unreclaimable_bytes, snap.wal_len);
    assert_eq!(iso.read_mark_slots[4].mark_frame, Some(4));
    assert_eq!(iso.read_mark_slots[4].holder_conns, vec![4, 5]);

    let r5 = iso
        .readers
        .iter()
        .find(|r| r.conn_slot == 5)
        .expect("R5 snapshot entry");
    assert!(r5.is_open && r5.in_tx);
    assert_eq!(r5.read_mark_slot, Some(4));
    assert_eq!(r5.read_mark_frame, Some(4));
    assert_eq!(r5.snapshot_frame, Some(5));
    assert!(
        r5.shm_busy_probes > 0,
        "R5 should record xShmLock BUSY probes when probing READ1..READ4"
    );

    // PASSIVE backfills up to R1's mark (1/5).
    let p1 = checkpoint(CheckpointMode::Passive).expect("passive while R1..R5 pinned");
    assert_eq!(p1.checkpointed_frames, 1);
    assert_eq!(p1.log_frames, 5);

    // Release R1 -> R2 -> R3 -> R4 sequentially; nBackfill steps 2 -> 3 -> 4 -> 4 (capped by R5!).
    for (slot, expected_backfill) in [(1u8, 2u32), (2, 3), (3, 4), (4, 4)] {
        exec_sql(slot, "COMMIT;").expect("release reader");
        let p = checkpoint(CheckpointMode::Passive).expect("stepped passive");
        assert_eq!(p.checkpointed_frames, expected_backfill as i32);
        let s_step = snapshot().expect("stepped snapshot");
        assert_eq!(
            s_step.isolation.n_backfill, expected_backfill,
            "after releasing R{slot}"
        );
    }

    // TRUNCATE remains SQLITE_BUSY while R5 holds READ4.
    let busy_trunc = checkpoint(CheckpointMode::Truncate).expect("truncate while R5 pinned");
    assert!(busy_trunc.busy);
    assert!(!read_arena(ArenaFile::Wal).is_empty());

    // Releasing R5 lets TRUNCATE reset -wal to 0 B.
    exec_sql(5, "COMMIT;").expect("release R5");
    let ok_trunc = checkpoint(CheckpointMode::Truncate).expect("truncate after R5 release");
    assert!(!ok_trunc.busy);
    assert_eq!(ok_trunc.rc, 0);
    assert_eq!(ok_trunc.log_frames, 0);
    assert_eq!(ok_trunc.checkpointed_frames, 0);
    assert_eq!(read_arena(ArenaFile::Wal).len(), 0);
    let final_snap = snapshot().expect("final snapshot");
    assert_eq!(final_snap.isolation.n_backfill, 0);
}

#[test]
fn two_readers_at_same_frame_share_read_mark_slot() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'a'); COMMIT;").expect("f1");
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'b'); COMMIT;").expect("f2");

    exec_sql(1, "BEGIN; SELECT count(*) FROM ledger;").expect("pin R1 at F2");
    exec_sql(2, "BEGIN; SELECT count(*) FROM ledger;").expect("pin R2 at F2");

    let snap = snapshot().expect("snapshot");
    assert_eq!(snap.isolation.read_mark_slots[1].mark_frame, Some(2));
    assert_eq!(snap.isolation.read_mark_slots[1].holder_conns, vec![1, 2]);
}

#[test]
fn stale_reader_write_upgrade_returns_sqlite_busy_snapshot() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'v1'); COMMIT;").expect("f1");
    assert_eq!(
        exec_sql(1, "BEGIN; SELECT count(*) FROM ledger;")
            .expect("pin R1 at F1")
            .rows,
        vec![vec![s("1")]]
    );
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'v2'); COMMIT;").expect("f2");

    let err = exec_sql(1, "INSERT INTO ledger VALUES (99, 'stale');")
        .expect_err("stale reader write upgrade must fail with SQLITE_BUSY_SNAPSHOT");
    assert!(err.contains("(5)"), "expected primary rc=5, got: {err}");
    let snap = snapshot().expect("snapshot after BUSY_SNAPSHOT");
    assert_eq!(
        snap.last_extended_rc, 517,
        "expected SQLITE_BUSY_SNAPSHOT (517)"
    );

    // Reader keeps its pinned snapshot intact after the rejected write.
    let still = exec_sql(1, "SELECT count(*) FROM ledger;").expect("R1 re-read");
    assert_eq!(still.rows, vec![vec![s("1")]]);
}

#[test]
fn read0_allows_truncate_when_backfilled_and_blocks_indirectly_when_behind() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'a'); COMMIT;").expect("f1");
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'b'); COMMIT;").expect("f2");
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'c'); COMMIT;").expect("f3");
    let p = checkpoint(CheckpointMode::Passive).expect("passive backfill to mxFrame=3");
    assert_eq!(p.checkpointed_frames, 3);
    assert_eq!(p.log_frames, 3);

    // R1 pins after full backfill -> acquires READ0 (main.db snapshot).
    assert_eq!(
        exec_sql(1, "BEGIN; SELECT count(*) FROM ledger;")
            .expect("pin R1 on READ0")
            .rows,
        vec![vec![s("3")]]
    );
    let snap1 = snapshot().expect("snapshot with READ0 at parity");
    let r0 = &snap1.isolation.read_mark_slots[0];
    assert_eq!(r0.holder_conns, vec![1]);
    assert!(!r0.blocks_backfill);
    assert!(!r0.blocks_truncate);
    assert!(!r0.blocks_truncate_indirect);
    assert_eq!(snap1.isolation.mx_safe_frame, 3);
    assert_eq!(snap1.isolation.wal_unreclaimable_bytes, 0);

    // TRUNCATE succeeds cleanly while READ0 is held at parity.
    let tr1 = checkpoint(CheckpointMode::Truncate).expect("truncate under READ0 parity");
    assert!(!tr1.busy);
    assert_eq!(tr1.rc, 0);
    assert_eq!(read_arena(ArenaFile::Wal).len(), 0);
    assert_eq!(
        exec_sql(1, "SELECT count(*) FROM ledger;")
            .expect("R1 still reads 3 rows from main.db")
            .rows,
        vec![vec![s("3")]]
    );

    // New frame while R1 holds READ0 -> indirect TRUNCATE block and F3 clears old WAL frame label.
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (4, 'd'); COMMIT;").expect("f4 new WAL gen");
    let snap2 = snapshot().expect("snapshot with READ0 behind new WAL");
    assert!(snap2.wal_len > 0);
    assert!(snap2.isolation.read_mark_slots[0].blocks_backfill);
    assert!(!snap2.isolation.read_mark_slots[0].blocks_truncate);
    assert!(snap2.isolation.read_mark_slots[0].blocks_truncate_indirect);
    assert_eq!(snap2.isolation.mx_safe_frame, 0);
    assert_eq!(snap2.isolation.wal_unreclaimable_bytes, snap2.wal_len);
    let r1_after = snap2
        .isolation
        .readers
        .iter()
        .find(|r| r.conn_slot == 1)
        .expect("R1 entry");
    assert_eq!(r1_after.read_mark_slot, Some(0));
    assert_eq!(
        r1_after.snapshot_frame, None,
        "F3: READ0 snapshot_frame from old WAL generation must be cleared after WAL reset"
    );

    let p2 = checkpoint(CheckpointMode::Passive).expect("passive blocked by READ0");
    assert_eq!(p2.checkpointed_frames, 0);
    assert_eq!(p2.log_frames, 1);

    let tr2 = checkpoint(CheckpointMode::Truncate).expect("truncate indirectly blocked by READ0");
    assert!(tr2.busy);
    assert_eq!(tr2.rc, 5);
}

#[test]
fn close_last_connection_preserves_wal_with_no_ckpt_on_close() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    exec_sql(
        0,
        "BEGIN; INSERT INTO ledger VALUES (1, 'keep-in-wal'); COMMIT;",
    )
    .expect("f1");
    exec_sql(1, "BEGIN; SELECT count(*) FROM ledger;").expect("pin R1");
    let wal_len_before = read_arena(ArenaFile::Wal).len();
    assert!(wal_len_before > 32);

    // Closing R1 releases its SHM lock and marks slot 1 closed.
    close_conn(1).expect("close R1");
    let snap_after_r1 = snapshot().expect("snapshot after closing R1");
    assert!(!snap_after_r1.isolation.readers[1].is_open);
    assert!(snap_after_r1.isolation.read_mark_slots[1]
        .holder_conns
        .is_empty());
    assert_eq!(read_arena(ArenaFile::Wal).len(), wal_len_before);

    // Closing the last open connection (slot 0) must NOT auto-checkpoint or delete -wal (R3).
    close_conn(0).expect("close last open conn slot 0");
    assert_eq!(
        read_arena(ArenaFile::Wal).len(),
        wal_len_before,
        "SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE must preserve -wal when last connection closes"
    );

    // Reopening via exec_sql still observes the committed row in -wal.
    let q = exec_sql(0, "SELECT label FROM ledger WHERE id = 1;").expect("reopen and query");
    assert_eq!(q.rows, vec![vec![s("keep-in-wal")]]);
}

#[test]
fn torn_sector_fault_halts_recovery_at_frame_k() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT NOT NULL);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    for r in 1..=5 {
        exec_sql(
            0,
            &format!("BEGIN; INSERT INTO ledger VALUES ({r}, 'row-{r}-payload'); COMMIT;"),
        )
        .expect("insert row");
    }

    // Overwrite last 512 B of Frame 4 payload with 0x00 (torn sector write)
    inject_fault(FaultKind::TornSector, 4, 4096 - 512, 0x00).expect("inject torn sector");
    let snap = snapshot().expect("snapshot after torn sector");
    let wal = snap.wal.as_ref().expect("wal present");
    assert_eq!(wal.first_invalid_frame, Some(4));
    assert_eq!(wal.frames[3].status, FrameStatus::ChecksumMismatch);
    assert_eq!(wal.frames[4].status, FrameStatus::AfterBreak);

    let bdiff = snap
        .break_frame_diff
        .as_ref()
        .expect("break_frame_diff populated for Frame 4");
    assert_eq!(bdiff.frame_index, 4);
    assert!(bdiff.differing_bits > 0);
    assert_eq!(bdiff.sector_checkpoints[7].matches_baseline, Some(false));
    let wdiff = snap.wal_diff.as_ref().expect("wal_diff populated");
    assert!(wdiff.changed_bytes > 0);

    // On-demand diff works for any frame too
    let f1_diff = frame_checksum_diff(1).expect("Frame 1 diff");
    assert_eq!(f1_diff.status, FrameStatus::Valid);
    assert_eq!(f1_diff.differing_bits, 0);

    simulate_power_cut(0).expect("power cut recovery");
    let rows = exec_sql(0, "SELECT id FROM ledger ORDER BY id;").expect("surviving rows");
    assert_eq!(rows.rows, vec![vec![s("1")], vec![s("2")], vec![s("3")]]);
}

#[test]
fn salt_mismatch_fault_halts_recovery_despite_matching_checksum() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    for r in 1..=4 {
        exec_sql(
            0,
            &format!("BEGIN; INSERT INTO ledger VALUES ({r}, 'salt-row-{r}'); COMMIT;"),
        )
        .expect("insert");
    }

    inject_fault(FaultKind::SaltMismatch, 3, 1, 0).expect("inject salt_1 ^= 1 on Frame 3");
    let snap = snapshot().expect("snapshot after salt mismatch");
    let wal = snap.wal.as_ref().expect("wal");
    assert_eq!(wal.first_invalid_frame, Some(3));
    assert_eq!(wal.frames[2].status, FrameStatus::SaltMismatch);
    assert_eq!(
        wal.frames[2].stored_checksum, wal.frames[2].expected_checksum,
        "salt fields at [+8..+16) are excluded from SQLite rolling (s0, s1) checksum"
    );
    let bdiff = snap.break_frame_diff.as_ref().expect("break_frame_diff");
    assert_eq!(bdiff.differing_bits, 0);
    assert!(!bdiff.salt_matches);
    assert_eq!(bdiff.salt_byte_xor, [0, 0, 0, 1, 0, 0, 0, 0]);

    simulate_power_cut(0).expect("recover");
    let rows = exec_sql(0, "SELECT id FROM ledger ORDER BY id;").expect("query");
    assert_eq!(rows.rows, vec![vec![s("1")], vec![s("2")]]);
}

#[test]
fn natural_checkpoint_cycle_produces_real_stale_salt_tail() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    for r in 1..=5 {
        exec_sql(
            0,
            &format!("BEGIN; INSERT INTO ledger VALUES ({r}, 'gen0-{r}'); COMMIT;"),
        )
        .expect("gen0 insert");
    }
    let p = checkpoint(CheckpointMode::Passive).expect("passive backfill all 5 frames");
    assert_eq!(p.checkpointed_frames, 5);

    // Next commits wrap WAL back to Frame 1 with salt_1+1 & new salt_2, leaving stale F3..F5 tail.
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (6, 'gen1-6'); COMMIT;").expect("gen1-6");
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (7, 'gen1-7'); COMMIT;").expect("gen1-7");

    let snap = snapshot().expect("snapshot with natural stale-salt tail");
    let wal = snap.wal.as_ref().expect("wal");
    assert_eq!(snap.wal_len, 32 + 5 * 4120);
    assert_eq!(snap.isolation.mx_frame, 2);
    assert_eq!(wal.first_invalid_frame, Some(3));
    assert_eq!(wal.frames[0].status, FrameStatus::Valid);
    assert_eq!(wal.frames[1].status, FrameStatus::Valid);
    assert_eq!(wal.frames[2].status, FrameStatus::SaltMismatch);
    assert_eq!(wal.frames[3].status, FrameStatus::AfterBreak);

    simulate_power_cut(0).expect("recover natural stale-salt tail");
    let rows = exec_sql(0, "SELECT count(*) FROM ledger;").expect("count");
    assert_eq!(rows.rows, vec![vec![s("7")]]);
}

#[test]
fn inject_fault_enforces_strict_r7_validation_and_noop_guards() {
    let _g = lock_engine();
    init_engine(4096).expect("init engine");
    // Empty WAL must reject any fault injection.
    assert!(inject_fault(FaultKind::BitFlip, 1, 0, 1).is_err());

    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'ok'); COMMIT;").expect("f1");

    // Out-of-bounds & wasm32 overflow-prone frame indices
    assert!(inject_fault(FaultKind::BitFlip, 0, 0, 1).is_err());
    assert!(inject_fault(FaultKind::BitFlip, u32::MAX, 0, 1).is_err());
    assert!(inject_fault(FaultKind::BitFlip, 2, 0, 1).is_err());

    // Strict per-fault parameter bounds
    assert!(inject_fault(FaultKind::BitFlip, 1, 0, 0).is_err());
    assert!(inject_fault(FaultKind::BitFlip, 1, 0, 256).is_err());
    assert!(inject_fault(FaultKind::BitFlip, 1, 4120, 1).is_err());
    assert!(inject_fault(FaultKind::BitFlip, 1, u32::MAX, 1).is_err());
    assert!(inject_fault(FaultKind::TornSector, 1, 4096, 0).is_err());
    assert!(inject_fault(FaultKind::TornSector, 1, 0, 256).is_err());
    assert!(inject_fault(FaultKind::TornTruncate, 1, 4096, 0).is_err());
    assert!(inject_fault(FaultKind::TornTruncate, 1, 100, 1).is_err());
    assert!(inject_fault(FaultKind::SaltMismatch, 1, 0, 0).is_err());
    assert!(inject_fault(FaultKind::ZeroPage, 1, 1, 0).is_err());
    assert!(inject_fault(FaultKind::ZeroPage, 1, 0, 1).is_err());

    // No-op mutation guard: first ZeroPage succeeds; second ZeroPage on same frame is a no-op -> error!
    inject_fault(FaultKind::ZeroPage, 1, 0, 0).expect("first ZeroPage mutates page_no");
    assert!(
        inject_fault(FaultKind::ZeroPage, 1, 0, 0).is_err(),
        "second ZeroPage is a 0-byte no-op and must be rejected"
    );

    // TornSector with same fill byte twice -> second call is a 0-byte no-op -> error!
    inject_fault(FaultKind::TornSector, 1, 4096 - 512, 0xAA).expect("first TornSector 0xAA");
    assert!(
        inject_fault(FaultKind::TornSector, 1, 4096 - 512, 0xAA).is_err(),
        "second identical TornSector is a 0-byte no-op and must be rejected"
    );
}

fn expected_backfill_page_writes(wal: &WalFileDecoded, mx_frame: u32, mx_safe_frame: u32) -> u32 {
    let mut newest_frame_by_page = HashMap::<u32, u32>::new();
    for f in wal.frames.iter().filter(|f| f.index <= mx_frame) {
        newest_frame_by_page.insert(f.page_no, f.index);
    }
    newest_frame_by_page
        .values()
        .filter(|&&latest_idx| latest_idx <= mx_safe_frame)
        .count() as u32
}

#[test]
fn four_checkpoint_modes_diverge_on_tip_pinned_reader() {
    let _g = lock_engine();

    let setup_tip_pin = || {
        init_engine(4096).expect("init");
        exec_sql(
            0,
            "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
        )
        .expect("create");
        let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");
        for r in 1..=4 {
            exec_sql(
                0,
                &format!("BEGIN; INSERT INTO ledger VALUES ({r}, 'tip-{r}'); COMMIT;"),
            )
            .expect("insert");
        }
        exec_sql(1, "BEGIN; SELECT count(*) FROM ledger;").expect("pin R1 at tip F4");
    };

    for (mode, expect_busy, expect_contended) in [
        (CheckpointMode::Passive, false, vec![]),
        (CheckpointMode::Full, false, vec![]),
        (CheckpointMode::Restart, true, vec!["READ1"]),
        (CheckpointMode::Truncate, true, vec!["READ1"]),
    ] {
        setup_tip_pin();
        let pre = snapshot().expect("pre snapshot");
        let exp_writes = expected_backfill_page_writes(
            pre.wal.as_ref().expect("wal"),
            pre.isolation.mx_frame,
            pre.isolation.mx_safe_frame,
        );
        let res = checkpoint_on(5, mode).expect("checkpoint_on slot 5");
        assert_eq!(res.conn_slot, 5);
        assert_eq!(res.busy, expect_busy, "mode {mode:?}");
        assert!(!res.locked);
        assert!(res.frames_available);
        assert_eq!(res.log_frames, 4, "mode {mode:?}");
        assert_eq!(res.checkpointed_frames, 4, "mode {mode:?}");
        assert_eq!(res.main_pages_written, exp_writes, "mode {mode:?}");
        assert!(!res.wal_truncated, "mode {mode:?}");
        let expected_busy: Vec<String> = expect_contended.into_iter().map(String::from).collect();
        assert_eq!(
            res.locks_busy, expected_busy,
            "exact contended lock for {mode:?}"
        );
    }

    // F4 check on mid-pin: R1 pinned at F1 behind mxFrame=4 -> pnCkpt=1/4, 0 main.db writes.
    init_engine(4096).expect("init");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'm1'); COMMIT;").expect("f1");
    exec_sql(1, "BEGIN; SELECT count(*) FROM ledger;").expect("pin R1 at F1");
    for r in 2..=4 {
        exec_sql(
            0,
            &format!("BEGIN; INSERT INTO ledger VALUES ({r}, 'm{r}'); COMMIT;"),
        )
        .expect("insert");
    }
    let pre_mid = snapshot().expect("pre mid-pin");
    assert_eq!(
        expected_backfill_page_writes(
            pre_mid.wal.as_ref().expect("wal"),
            pre_mid.isolation.mx_frame,
            pre_mid.isolation.mx_safe_frame,
        ),
        0
    );
    let mid_full = checkpoint_on(5, CheckpointMode::Full).expect("mid-pin FULL");
    assert!(mid_full.busy);
    assert_eq!(mid_full.checkpointed_frames, 1);
    assert_eq!(mid_full.log_frames, 4);
    assert_eq!(mid_full.main_pages_written, 0);
    assert_eq!(mid_full.locks_busy, vec!["READ1".to_string()]);
}

#[test]
fn active_writer_downgrades_full_restart_truncate_to_passive_then_busy() {
    let _g = lock_engine();

    let setup_active_writer = || {
        init_engine(4096).expect("init");
        exec_sql(
            0,
            "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
        )
        .expect("create");
        let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");
        for r in 1..=3 {
            exec_sql(
                0,
                &format!("BEGIN; INSERT INTO ledger VALUES ({r}, 'aw-{r}'); COMMIT;"),
            )
            .expect("insert");
        }
        // Conn 0 holds uncommitted WRITE lock while Checkpointer (slot 5) runs checkpoints.
        exec_sql(
            0,
            "BEGIN IMMEDIATE; INSERT INTO ledger VALUES (99, 'uncommitted');",
        )
        .expect("hold WRITE lock");
    };

    setup_active_writer();
    let passive = checkpoint_on(5, CheckpointMode::Passive).expect("PASSIVE under active writer");
    assert!(!passive.busy);
    assert_eq!(passive.rc, 0);
    assert_eq!(passive.log_frames, 3);
    assert_eq!(passive.checkpointed_frames, 3);
    assert_eq!(passive.n_backfill_before, 0);
    assert_eq!(passive.n_backfill_after, 3);
    assert!(passive.main_pages_written > 0);
    assert!(passive.locks_busy.is_empty());
    assert!(!passive.wal_truncated);

    // B2: FULL, RESTART, and TRUNCATE downgrade to PASSIVE backfill (same pages written),
    // then return SQLITE_BUSY (5) with locks_busy == ["WRITE"].
    for mode in [
        CheckpointMode::Full,
        CheckpointMode::Restart,
        CheckpointMode::Truncate,
    ] {
        setup_active_writer();
        let res = checkpoint_on(5, mode).expect("busy mode under active writer");
        assert!(res.busy, "{mode:?} must return SQLITE_BUSY");
        assert_eq!(res.rc, 5);
        assert_eq!(res.locks_busy, vec!["WRITE".to_string()], "{mode:?}");
        assert_eq!(
            res.checkpointed_frames, passive.checkpointed_frames,
            "{mode:?}"
        );
        assert_eq!(res.n_backfill_after, passive.n_backfill_after, "{mode:?}");
        assert_eq!(
            res.main_pages_written, passive.main_pages_written,
            "{mode:?}"
        );
        assert!(!res.wal_truncated, "{mode:?}");
    }
}

#[test]
fn idle_wal_truncate_vs_restart_wal_length() {
    let _g = lock_engine();

    let setup_idle = || {
        init_engine(4096).expect("init");
        exec_sql(
            0,
            "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
        )
        .expect("create");
        let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");
        for r in 1..=4 {
            exec_sql(
                0,
                &format!("BEGIN; INSERT INTO ledger VALUES ({r}, 'idle-{r}'); COMMIT;"),
            )
            .expect("insert");
        }
    };

    setup_idle();
    let restart = checkpoint_on(5, CheckpointMode::Restart).expect("idle RESTART");
    assert!(!restart.busy);
    assert_eq!(restart.checkpointed_frames, 4);
    assert_eq!(restart.log_frames, 4);
    assert!(!restart.wal_truncated);
    assert_eq!(restart.wal_len_after, 32 + 4 * 4120);

    setup_idle();
    let trunc = checkpoint_on(5, CheckpointMode::Truncate).expect("idle TRUNCATE");
    assert!(!trunc.busy);
    assert_eq!(trunc.checkpointed_frames, 0);
    assert_eq!(trunc.log_frames, 0);
    assert!(trunc.wal_truncated);
    assert_eq!(trunc.wal_len_after, 0);
}

#[test]
fn large_300_frame_checkpoint_stats_unaffected_by_event_ring_overflow() {
    let _g = lock_engine();
    init_engine(4096).expect("init");
    exec_sql(
        0,
        "CREATE TABLE blobs (id INTEGER PRIMARY KEY, data BLOB NOT NULL);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    // Single transaction inserting 300 ~3 KiB blobs -> > 300 distinct WAL pages, > 600 VFS events (> 512 ring).
    exec_sql(
        0,
        "WITH RECURSIVE c(n) AS (
           SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 300
         )
         INSERT INTO blobs SELECT n, zeroblob(3000) FROM c;",
    )
    .expect("insert 300 blobs");

    let pre = snapshot().expect("pre large ckpt snapshot");
    let pre_wal = pre.wal.as_ref().expect("large WAL");
    assert!(
        pre_wal.frames.len() >= 250,
        "expected >= 250 WAL frames, got {}",
        pre_wal.frames.len()
    );
    let expected_writes =
        expected_backfill_page_writes(pre_wal, pre.isolation.mx_frame, pre.isolation.mx_safe_frame);
    assert!(expected_writes >= 250);

    let res = checkpoint_on(5, CheckpointMode::Passive).expect("large PASSIVE checkpoint");
    assert!(!res.busy);
    assert_eq!(
        res.main_pages_written, expected_writes,
        "R1: exact C AnatomistCkptStats must record all {} writes despite 512-entry event ring overflow",
        expected_writes
    );
}

#[test]
fn checkpoint_on_connection_with_open_tx_returns_sqlite_locked() {
    let _g = lock_engine();
    init_engine(4096).expect("init");
    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");
    exec_sql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'v1'); COMMIT;").expect("f1");
    exec_sql(1, "BEGIN; SELECT count(*) FROM ledger;").expect("pin R1");

    // R4: checkpointing on a connection that holds an open transaction returns SQLITE_LOCKED (6) with -1/-1.
    let res =
        checkpoint_on(1, CheckpointMode::Passive).expect("checkpoint_on open tx returns struct");
    assert_eq!(res.rc, 6);
    assert!(res.locked);
    assert!(!res.busy);
    assert!(!res.frames_available);
    assert_eq!(res.log_frames, -1);
    assert_eq!(res.checkpointed_frames, -1);
}

const FIXTURE_SAMPLE_DB: &[u8] = include_bytes!("fixtures/sample.db");
const FIXTURE_SAMPLE_WAL: &[u8] = include_bytes!("fixtures/sample.db-wal");

#[test]
fn import_real_sample_db_and_wal_fixture_stage_then_recover() {
    let _g = lock_engine();

    // Stage raw (recover_now = false): inspect raw 3-frame WAL with Frame 3 SaltMismatch, -shm unmapped.
    let stage_out =
        import_arena(FIXTURE_SAMPLE_DB, FIXTURE_SAMPLE_WAL, false).expect("stage raw fixture");
    assert_eq!(stage_out, ImportOutcome::Loaded);
    let raw_snap = snapshot().expect("raw snapshot");
    assert_eq!(raw_snap.main_db_len, FIXTURE_SAMPLE_DB.len());
    assert_eq!(raw_snap.wal_len, FIXTURE_SAMPLE_WAL.len());
    assert_eq!(
        raw_snap.shm_len, 0,
        "-shm must stay unmapped before recovery"
    );
    let raw_wal = raw_snap.wal.as_ref().expect("raw WAL decoded");
    assert_eq!(raw_wal.frames.len(), 3);
    assert_eq!(raw_wal.frames[2].status, FrameStatus::SaltMismatch);
    let diag_raw = raw_snap
        .import_diagnostics
        .as_ref()
        .expect("import_diagnostics present");
    assert_eq!(diag_raw.page_size, 4096);
    assert!(!diag_raw.recovered);
    assert_eq!(diag_raw.quick_check_ok, None);
    assert_eq!(diag_raw.recovery_error, None);

    // R3: opening & closing a connection on raw-imported WAL does not auto-checkpoint or delete -wal.
    let _ = exec_sql(1, "SELECT 1;");
    close_conn(1).expect("close slot 1");
    assert_eq!(
        read_arena(ArenaFile::Wal).len(),
        FIXTURE_SAMPLE_WAL.len(),
        "NO_CKPT_ON_CLOSE must preserve imported -wal on close"
    );

    // F5: simulate_power_cut(0) runs real walIndexRecover() AND PRAGMA quick_check(1).
    simulate_power_cut(0).expect("recover staged fixture");
    let rec_snap = snapshot().expect("post-recovery snapshot");
    let diag_rec = rec_snap
        .import_diagnostics
        .as_ref()
        .expect("import_diagnostics preserved after recovery");
    assert!(diag_rec.recovered);
    assert_eq!(diag_rec.recovery_error, None);
    assert_eq!(
        diag_rec.quick_check_ok,
        Some(true),
        "F5: quick_check_ok must be Some(true) after simulate_power_cut recovery"
    );

    // Committed rows from F1..F2 are recovered and stale Frame 3 is ignored.
    let rows = exec_sql(0, "SELECT id, account FROM ledger ORDER BY id;").expect("query ledger");
    assert!(
        rows.rows.len() >= 2,
        "expected recovered ledger rows, got {:?}",
        rows.rows
    );
}

#[test]
fn import_db_only_without_wal_handles_empty_slice_cleanly() {
    let _g = lock_engine();
    let out =
        import_arena(FIXTURE_SAMPLE_DB, &[], true).expect("import db-only with empty WAL slice");
    assert_eq!(out, ImportOutcome::Loaded);
    let snap = snapshot().expect("snapshot");
    assert_eq!(snap.main_db_len, FIXTURE_SAMPLE_DB.len());
    assert_eq!(snap.wal_len, 0);
    let diag = snap.import_diagnostics.as_ref().expect("diagnostics");
    assert!(diag.recovered);
    assert_eq!(diag.recovery_error, None);
    assert_eq!(diag.quick_check_ok, Some(true));
    let q = exec_sql(0, "SELECT id, account FROM ledger ORDER BY id;").expect("query main.db");
    assert_eq!(q.rows.len(), 1);
    assert_eq!(q.rows[0][1], s("treasury"));
}

#[test]
fn import_supports_non_4096_page_size_round_trip() {
    let _g = lock_engine();
    init_engine(1024).expect("init 1024B engine");
    exec_sql(
        0,
        "CREATE TABLE smallpg (id INTEGER PRIMARY KEY, note TEXT);",
    )
    .expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");
    exec_sql(
        0,
        "BEGIN; INSERT INTO smallpg VALUES (1, 'pg1024-ok'); COMMIT;",
    )
    .expect("f1");
    exec_sql(
        0,
        "BEGIN; INSERT INTO smallpg VALUES (2, 'pg1024-wal'); COMMIT;",
    )
    .expect("f2");

    let db_bytes = read_arena(ArenaFile::MainDb);
    let wal_bytes = read_arena(ArenaFile::Wal);
    assert!(wal_bytes.len() > 32);

    // Switch to a fresh 4096 B engine, then re-import the 1024 B pair.
    init_engine(4096).expect("reset to 4096B");
    import_arena(&db_bytes, &wal_bytes, true).expect("import 1024B pair");
    let snap = snapshot().expect("1024B snapshot");
    assert_eq!(snap.db_header.as_ref().expect("hdr").page_size, 1024);
    assert_eq!(snap.wal.as_ref().expect("wal").header.page_size, 1024);
    assert_eq!(
        snap.import_diagnostics
            .as_ref()
            .expect("diag")
            .quick_check_ok,
        Some(true)
    );
    let q = exec_sql(0, "SELECT id, note FROM smallpg ORDER BY id;").expect("query 1024B");
    assert_eq!(
        q.rows,
        vec![vec![s("1"), s("pg1024-ok")], vec![s("2"), s("pg1024-wal")]]
    );
}

#[test]
fn import_rejects_bad_magic_truncated_and_oversized_without_clobbering() {
    let _g = lock_engine();
    init_engine(4096).expect("init live arena");
    exec_sql(
        0,
        "CREATE TABLE guard_tbl (id INTEGER PRIMARY KEY, tag TEXT);",
    )
    .expect("create");
    exec_sql(0, "INSERT INTO guard_tbl VALUES (7, 'still-alive');").expect("seed");

    // Bad magic
    let mut bad_magic = vec![0u8; 4096];
    bad_magic[0..16].copy_from_slice(b"NotAnSQLiteFile!");
    assert!(import_arena(&bad_magic, &[], true).is_err());

    // Truncated (< 100 B)
    assert!(import_arena(&FIXTURE_SAMPLE_DB[0..64], &[], true).is_err());

    // Misaligned DB size (not a multiple of page_size)
    assert!(import_arena(&FIXTURE_SAMPLE_DB[0..4100], &[], true).is_err());

    // Oversized (> 4 MiB)
    let huge = vec![0u8; 4 * 1024 * 1024 + 4096];
    assert!(import_arena(&huge, &[], true).is_err());

    // Prior live arena must remain 100% intact!
    let q = exec_sql(0, "SELECT id, tag FROM guard_tbl;").expect("prior arena unharmed");
    assert_eq!(q.rows, vec![vec![s("7"), s("still-alive")]]);
}

#[test]
fn import_damaged_db_post_swap_recovery_failure_reports_honest_state() {
    type DamageCase = (&'static str, fn(&mut [u8]), &'static str);
    let _g = lock_engine();

    let cases: [DamageCase; 3] = [
        (
            "zeroed payload-fraction bytes 21..24",
            |buf| {
                buf[21] = 0;
                buf[22] = 0;
                buf[23] = 0;
            },
            "not a database",
        ),
        (
            "unknown file-format version bytes 18..20",
            |buf| {
                buf[18] = 3;
                buf[19] = 3;
            },
            "not a database",
        ),
        (
            "corrupt page-1 B-tree type byte at offset 100",
            |buf| {
                buf[100] = 0xff;
            },
            "malformed",
        ),
    ];

    for (label, mutate, expected_err_substr) in cases {
        init_engine(4096).expect("init prior arena");
        exec_sql(
            0,
            "CREATE TABLE guard_tbl (id INTEGER PRIMARY KEY, tag TEXT);
             INSERT INTO guard_tbl VALUES (1, 'prior-state');",
        )
        .expect("seed prior arena");
        let _ = checkpoint(CheckpointMode::Truncate).expect("populate last_checkpoint");
        let prior_snap = snapshot().expect("prior snapshot");
        assert!(prior_snap.last_checkpoint.is_some());

        let mut damaged = FIXTURE_SAMPLE_DB.to_vec();
        mutate(&mut damaged);

        // CR1: Passes Phase 1 header checks, swaps arena, then fails SQLite open/recovery.
        let outcome =
            import_arena(&damaged, &[], true).expect("post-swap recovery failure returns Outcome");
        assert_eq!(
            outcome,
            ImportOutcome::RecoveryFailed,
            "case '{label}' must distinguish post-swap recovery failure from clean Loaded"
        );

        let snap = snapshot().expect("post-import snapshot");
        assert_eq!(
            snap.main_db_len,
            damaged.len(),
            "case '{label}': arena was swapped to damaged fixture"
        );
        assert_eq!(snap.wal_len, 0, "case '{label}': -wal replaced with 0 B");
        assert!(
            snap.last_checkpoint.is_none(),
            "case '{label}': stale last_checkpoint from prior arena must be cleared on swap"
        );
        let diag = snap
            .import_diagnostics
            .as_ref()
            .expect("import_diagnostics must be present");
        assert!(
            !diag.recovered,
            "case '{label}': recovered must be false when SQLite recovery fails"
        );
        let rec_err = diag
            .recovery_error
            .as_deref()
            .expect("recovery_error must capture SQLite failure text");
        assert!(
            rec_err.to_lowercase().contains(expected_err_substr),
            "case '{label}': expected '{expected_err_substr}' in recovery_error, got '{rec_err}'"
        );
    }
}
