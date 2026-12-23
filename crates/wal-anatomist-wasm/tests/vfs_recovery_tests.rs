use std::sync::Mutex;
use wal_anatomist_wasm::engine::{
    checkpoint, corrupt_byte, exec_sql, init_engine, memory_used, read_arena, simulate_power_cut,
    snapshot, truncate_wal, CheckpointMode,
};
use wal_anatomist_wasm::wal::FrameStatus;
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
