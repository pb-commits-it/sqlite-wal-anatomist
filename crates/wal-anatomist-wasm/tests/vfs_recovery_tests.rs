use std::sync::Mutex;
use wal_anatomist_wasm::engine::{
    checkpoint, corrupt_byte, exec_sql, init_engine, read_arena, simulate_power_cut, snapshot,
    truncate_wal, CheckpointMode,
};
use wal_anatomist_wasm::wal::FrameStatus;
use wal_anatomist_wasm::ArenaFile;

static ENGINE_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn power_cut_recovers_committed_frame_1_and_rolls_back_corrupted_frame_2() {
    let _g = ENGINE_LOCK.lock().unwrap();
    init_engine(4096).expect("init 4096B WAL engine");

    exec_sql(
        0,
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, label TEXT NOT NULL);",
    )
    .expect("create table");
    // Flush schema to main.db so WAL starts clean for data commits.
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

    // Flip 1 bit in the page payload of the first frame belonging to tx2.
    let target_frame = &wal2.frames[tx1_commit_idx as usize];
    let flip_offset = (target_frame.file_offset + 24 + 64) as u32;
    let raw_wal = read_arena(ArenaFile::Wal);
    let orig = raw_wal[flip_offset as usize];
    corrupt_byte(ArenaFile::Wal, flip_offset, orig ^ 0x01).expect("flip 1 bit");

    // Verify pure-Rust WAL decoder flags that exact frame as ChecksumMismatch.
    let pre_cut = snapshot().expect("snapshot after bit flip");
    let pre_wal = pre_cut.wal.expect("wal present");
    assert_eq!(
        pre_wal.frames[tx1_commit_idx as usize].status,
        FrameStatus::ChecksumMismatch
    );
    assert_eq!(pre_wal.first_invalid_frame, Some(tx1_commit_idx + 1));

    // Real SQLite closes without clean checkpoint, wipes -shm, reopens, runs walIndexRecover().
    simulate_power_cut(0).expect("power cut and recover");

    let rows = exec_sql(0, "SELECT id, label FROM ledger ORDER BY id;")
        .expect("query surviving rows after recovery");
    assert_eq!(
        rows.rows,
        vec![vec!["1".to_string(), "tx1-good".to_string()]],
        "SQLite walIndexRecover() must preserve tx1 and discard corrupted tx2"
    );

    let post_cut = snapshot().expect("snapshot after recovery");
    assert!(
        post_cut.vfs_events.iter().any(|e| e.op == "xShmLock"),
        "VFS trace records recovery SHM locking"
    );
}

#[test]
fn pinned_reader_blocks_truncate_checkpoint_until_commit() {
    let _g = ENGINE_LOCK.lock().unwrap();
    init_engine(4096).expect("init engine");
    exec_sql(
        0,
        "CREATE TABLE kv (k INTEGER PRIMARY KEY, v TEXT NOT NULL);
         INSERT INTO kv VALUES (1, 'v1');",
    )
    .expect("seed table");
    let _ = checkpoint(CheckpointMode::Truncate).expect("initial truncate");

    // Conn B pins a snapshot at v1.
    let r0 = exec_sql(1, "BEGIN; SELECT count(*) FROM kv;").expect("conn B pin");
    assert_eq!(r0.rows, vec![vec!["1".to_string()]]);

    // Conn A commits two more rows into -wal while Conn B holds aReadMark.
    exec_sql(0, "BEGIN; INSERT INTO kv VALUES (2, 'v2'); COMMIT;").expect("tx2");
    exec_sql(0, "BEGIN; INSERT INTO kv VALUES (3, 'v3'); COMMIT;").expect("tx3");

    let wal_before = read_arena(ArenaFile::Wal).len();
    assert!(wal_before > 32, "WAL holds uncommitted-to-main frames");

    // TRUNCATE checkpoint must hit SQLITE_BUSY / partial backfill because Conn B holds READ lock.
    let busy_res = checkpoint(CheckpointMode::Truncate).expect("checkpoint call returns struct");
    assert!(
        busy_res.busy || busy_res.checkpointed_frames < busy_res.log_frames,
        "TRUNCATE must be blocked by pinned Conn B: {busy_res:?}"
    );
    assert!(
        !read_arena(ArenaFile::Wal).is_empty(),
        "WAL must NOT shrink to 0 while Conn B holds aReadMark"
    );

    // Conn B still sees its pinned snapshot of 1 row.
    let r_pinned = exec_sql(1, "SELECT count(*) FROM kv;").expect("conn B still pinned");
    assert_eq!(r_pinned.rows, vec![vec!["1".to_string()]]);

    // Release Conn B's snapshot -> TRUNCATE now completes and shrinks -wal to 0 B.
    exec_sql(1, "COMMIT;").expect("conn B commit");
    let ok_res = checkpoint(CheckpointMode::Truncate).expect("truncate after release");
    assert!(!ok_res.busy, "TRUNCATE succeeds once Conn B releases lock");
    assert_eq!(ok_res.log_frames, 0);
    assert_eq!(read_arena(ArenaFile::Wal).len(), 0);

    let r_final = exec_sql(1, "SELECT count(*) FROM kv;").expect("conn B sees all 3 rows");
    assert_eq!(r_final.rows, vec![vec!["3".to_string()]]);
}

#[test]
fn enforces_bounds_on_fault_injection_and_untrusted_sql() {
    let _g = ENGINE_LOCK.lock().unwrap();
    init_engine(4096).expect("init engine");

    // Out-of-bounds byte corruption and invalid connection slots return clean errors.
    assert!(corrupt_byte(ArenaFile::Wal, 999_999, 0xff).is_err());
    assert!(exec_sql(9, "SELECT 1;").is_err());
    assert!(truncate_wal(100 * 1024 * 1024).is_err());

    // ATTACH DATABASE is blocked (SQLITE_MAX_ATTACHED=0).
    assert!(exec_sql(0, "ATTACH DATABASE 'other.db' AS other;").is_err());

    // Infinite recursive CTE is interrupted by progress handler step cap.
    let inf = exec_sql(
        0,
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt) SELECT sum(x) FROM cnt;",
    );
    assert!(inf.is_err(), "runaway recursive query must be interrupted");

    // dbstat virtual table is compiled in and queryable.
    exec_sql(0, "CREATE TABLE t_stat (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO t_stat VALUES (1, 'ok');")
        .expect("seed dbstat table");
    let st = exec_sql(
        0,
        "SELECT name, count(*) FROM dbstat WHERE name='t_stat' GROUP BY name;",
    )
    .expect("query dbstat vtab");
    assert_eq!(st.rows, vec![vec!["t_stat".to_string(), "1".to_string()]]);
}

#[test]
fn power_cut_drops_tail_frames_and_recovers_mid_frame_truncation() {
    let _g = ENGINE_LOCK.lock().unwrap();
    init_engine(4096).expect("init engine");
    exec_sql(0, "CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT);").expect("create");
    let _ = checkpoint(CheckpointMode::Truncate).expect("ckpt");

    exec_sql(0, "BEGIN; INSERT INTO items VALUES (1, 'keep'); COMMIT;").expect("tx1");
    exec_sql(0, "BEGIN; INSERT INTO items VALUES (2, 'drop'); COMMIT;").expect("tx2");

    // Drop the trailing frame via power cut parameter.
    simulate_power_cut(1).expect("power cut dropping 1 tail frame");
    let rows = exec_sql(0, "SELECT id, v FROM items ORDER BY id;").expect("select after drop");
    assert_eq!(rows.rows, vec![vec!["1".to_string(), "keep".to_string()]]);

    // Truncate mid-frame after another commit and verify recovery discards partial frame.
    exec_sql(0, "BEGIN; INSERT INTO items VALUES (3, 'partial'); COMMIT;").expect("tx3");
    let wal_len = read_arena(ArenaFile::Wal).len();
    assert!(wal_len > 32 + 4120);
    truncate_wal((wal_len - 500) as u32).expect("truncate mid-frame");
    simulate_power_cut(0).expect("recover after mid-frame truncation");

    let rows2 = exec_sql(0, "SELECT id, v FROM items ORDER BY id;").expect("select after trunc");
    assert_eq!(rows2.rows, vec![vec!["1".to_string(), "keep".to_string()]]);
}
