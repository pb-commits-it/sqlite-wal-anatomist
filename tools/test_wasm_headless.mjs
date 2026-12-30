import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import crypto from "node:crypto";

const WASM_PATH = path.resolve(process.argv[2] || "dist/wal_anatomist.wasm");
const MAX_WASM_BYTES = 1_100_000;

assert.ok(fs.existsSync(WASM_PATH), `Missing WASM artifact: ${WASM_PATH}`);
const wasmBytes = fs.readFileSync(WASM_PATH);
assert.ok(
  wasmBytes.length < MAX_WASM_BYTES,
  `WASM size ${wasmBytes.length} bytes exceeds ${MAX_WASM_BYTES} byte budget`
);

let memory;
const view = () => new DataView(memory.buffer);
const bytes = () => new Uint8Array(memory.buffer);

const wasiImports = {
  wasi_snapshot_preview1: {
    args_sizes_get: (argc, bufSz) => { view().setUint32(argc, 0, true); view().setUint32(bufSz, 0, true); return 0; },
    args_get: () => 0,
    environ_sizes_get: (cnt, bufSz) => { view().setUint32(cnt, 0, true); view().setUint32(bufSz, 0, true); return 0; },
    environ_get: () => 0,
    clock_time_get: (_id, _prec, outPtr) => { view().setBigUint64(outPtr, BigInt(Date.now()) * 1_000_000n, true); return 0; },
    random_get: (bufPtr, bufLen) => { crypto.randomFillSync(bytes().subarray(bufPtr, bufPtr + bufLen)); return 0; },
    fd_write: (_fd, iovsPtr, iovsLen, nwrittenPtr) => {
      let total = 0;
      const dv = view();
      for (let i = 0; i < iovsLen; i++) total += dv.getUint32(iovsPtr + i * 8 + 4, true);
      dv.setUint32(nwrittenPtr, total, true);
      return 0;
    },
    fd_read: (_fd, _iovs, _len, nreadPtr) => { view().setUint32(nreadPtr, 0, true); return 0; },
    fd_close: () => 0,
    fd_seek: (_fd, _off, _wh, newOffPtr) => { view().setBigUint64(newOffPtr, 0n, true); return 0; },
    fd_fdstat_get: () => 8,
    fd_prestat_get: () => 8,
    fd_prestat_dir_name: () => 8,
    proc_exit: (code) => { throw new Error(`WASM proc_exit(${code})`); },
    sched_yield: () => 0,
  },
};

const mod = new WebAssembly.Module(wasmBytes);
const imports = WebAssembly.Module.imports(mod);
assert.ok(
  imports.every((i) => i.module === "wasi_snapshot_preview1"),
  `Unexpected WASM imports: ${JSON.stringify(imports)}`
);
const instance = await WebAssembly.instantiate(mod, wasiImports);
const ex = instance.exports;
memory = ex.memory;
const dec = new TextDecoder();
const enc = new TextEncoder();

function readSnapshot() {
  const ptr = ex.anatomist_snapshot_json_ptr();
  const len = ex.anatomist_snapshot_json_len();
  assert.ok(ptr > 0 && len > 0, "snapshot JSON must be non-empty");
  return JSON.parse(dec.decode(bytes().subarray(ptr, ptr + len)));
}

function execSql(slot, sql) {
  const raw = enc.encode(sql);
  const ptr = ex.anatomist_alloc(raw.length);
  assert.ok(ptr !== 0, "anatomist_alloc returned null");
  bytes().set(raw, ptr);
  const rc = ex.anatomist_exec_sql(slot, ptr, raw.length);
  ex.anatomist_dealloc(ptr, raw.length);
  return rc;
}

function readArenaByte(file, offset) {
  const ptr = ex.anatomist_alloc(1);
  assert.ok(ptr !== 0, "anatomist_alloc returned null");
  const rc = ex.anatomist_arena_read(file, offset, ptr, 1);
  const val = bytes()[ptr];
  ex.anatomist_dealloc(ptr, 1);
  assert.equal(rc, 0, `arena read failed rc=${rc}`);
  return val;
}

// Test 1: Torn-frame 1-bit flip + real SQLite walIndexRecover() in WASM
assert.equal(ex.anatomist_init(4096), 0);
assert.equal(execSql(0, "CREATE TABLE ledger(id INTEGER PRIMARY KEY, label TEXT);"), 0);
assert.equal(ex.anatomist_checkpoint(3), 0);
assert.equal(execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'tx1-committed'); COMMIT;"), 0);
const s1 = readSnapshot();
const tx1End = s1.wal.last_valid_commit_frame;
assert.ok(tx1End >= 1);

assert.equal(execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'tx2-torn'); COMMIT;"), 0);
const s2 = readSnapshot();
const f2 = s2.wal.frames[tx1End];
const flipOff = f2.file_offset + 24 + 64;
const orig = readArenaByte(1, flipOff);
assert.equal(ex.anatomist_corrupt_byte(1, flipOff, orig ^ 0x01), 0);

const sCorrupt = readSnapshot();
assert.equal(sCorrupt.wal.frames[tx1End].status, "ChecksumMismatch");

assert.equal(ex.anatomist_simulate_power_cut(0), 0);
assert.equal(execSql(0, "SELECT id, label FROM ledger ORDER BY id;"), 0);
const sRecovered = readSnapshot();
assert.deepEqual(sRecovered.last_query.rows, [["1", "tx1-committed"]]);

// Test 2: Conn B pinned reader blocks TRUNCATE checkpoint until COMMIT in WASM
assert.equal(ex.anatomist_init(4096), 0);
assert.equal(execSql(0, "CREATE TABLE kv(k INTEGER PRIMARY KEY, v TEXT); INSERT INTO kv VALUES (1, 'a');"), 0);
assert.equal(ex.anatomist_checkpoint(3), 0);
assert.equal(execSql(1, "BEGIN; SELECT count(*) FROM kv;"), 0);
assert.equal(execSql(0, "BEGIN; INSERT INTO kv VALUES (2, 'b'); COMMIT;"), 0);
assert.equal(execSql(0, "BEGIN; INSERT INTO kv VALUES (3, 'c'); COMMIT;"), 0);

const ckptRc = ex.anatomist_checkpoint(3);
const sBusy = readSnapshot();
assert.ok(ckptRc !== 0 || sBusy.last_checkpoint.busy, "TRUNCATE must report SQLITE_BUSY while Conn B pins snapshot");
assert.ok(ex.anatomist_arena_len(1) > 0, "WAL remains non-empty while Conn B holds aReadMark");

assert.equal(execSql(1, "COMMIT;"), 0);
assert.equal(ex.anatomist_checkpoint(3), 0);
assert.equal(ex.anatomist_arena_len(1), 0, "WAL shrinks to 0 B after Conn B commits");

// Test 3: BLOB encoding, authorizer PRAGMA denial, and 32 MiB hard heap limit inside WASM
assert.equal(execSql(0, "SELECT x'FF00CAFE', NULL;"), 0);
const sBlob = readSnapshot();
assert.deepEqual(sBlob.last_query.rows, [["X'FF00CAFE'", null]]);
assert.notEqual(execSql(0, "PRAGMA journal_mode = DELETE;"), 0, "authorizer denies journal_mode mutation");

const regOomSql = "SELECT " + Array.from({ length: 170 }, () => "randomblob(220000)").join(", ") + ";";
assert.notEqual(execSql(0, regOomSql), 0, "37 MiB single-row blob query must hit SQLITE_NOMEM without trapping");
const sNomem = readSnapshot();
assert.match(sNomem.last_error || "", /out of memory/i, "WASM hard heap limit reports out of memory");
assert.equal(execSql(0, "SELECT 42;"), 0, "WASM engine stays healthy after SQLITE_NOMEM");
assert.deepEqual(readSnapshot().last_query.rows, [["42"]]);
assert.throws(
  () => ex.memory.grow(1024),
  RangeError,
  "WASM linear memory must be capped at <= 64 MiB (--max-memory=67108864)"
);

// Test 4: 6-connection multi-reader aReadMark[1..4] isolation, R5 READ4 slot-sharing, stepped backfill & close_conn
assert.equal(ex.anatomist_init(4096), 0);
assert.equal(execSql(0, "CREATE TABLE ledger(id INTEGER PRIMARY KEY, label TEXT);"), 0);
assert.equal(ex.anatomist_checkpoint(3), 0);
for (let r = 1; r <= 4; r++) {
  assert.equal(execSql(0, `BEGIN; INSERT INTO ledger VALUES (${r}, 'r${r}'); COMMIT;`), 0);
  assert.equal(execSql(r, "BEGIN; SELECT count(*) FROM ledger;"), 0);
  assert.deepEqual(readSnapshot().last_query.rows, [[String(r)]]);
}
assert.equal(execSql(0, "BEGIN; INSERT INTO ledger VALUES (5, 'r5'); COMMIT;"), 0);
assert.equal(execSql(5, "BEGIN; SELECT count(*) FROM ledger;"), 0);
const sMulti = readSnapshot();
assert.deepEqual(sMulti.last_query.rows, [["5"]], "R5 shares READ4 and sees snapshot F5 (5 rows)");
assert.deepEqual(sMulti.isolation.read_mark_slots[4].holder_conns, [4, 5]);
assert.equal(sMulti.isolation.readers[5].read_mark_slot, 4);
assert.equal(sMulti.isolation.readers[5].read_mark_frame, 4);
assert.equal(sMulti.isolation.readers[5].snapshot_frame, 5);
assert.ok(sMulti.isolation.readers[5].shm_busy_probes > 0, "R5 records xShmLock BUSY probes");

assert.equal(ex.anatomist_checkpoint(0), 0);
assert.equal(readSnapshot().isolation.n_backfill, 1);
for (const [slot, expectedBackfill] of [[1, 2], [2, 3], [3, 4], [4, 4]]) {
  assert.equal(execSql(slot, "COMMIT;"), 0);
  assert.equal(ex.anatomist_checkpoint(0), 0);
  assert.equal(readSnapshot().isolation.n_backfill, expectedBackfill);
}
assert.equal(ex.anatomist_checkpoint(3), 5, "TRUNCATE stays SQLITE_BUSY while R5 shares READ4");
assert.ok(ex.anatomist_arena_len(1) > 0);
assert.equal(ex.anatomist_close_conn(5), 0, "anatomist_close_conn releases R5 lock cleanly");
assert.equal(ex.anatomist_checkpoint(3), 0);
assert.equal(ex.anatomist_arena_len(1), 0, "WAL resets to 0 B after R5 closes");

// Test 5: R7/R8 fault injection (torn sector, salt mismatch, u32::MAX rejection) + on-demand frame_diff_json in WASM
function readFrameDiff(frameIdx) {
  assert.equal(ex.anatomist_frame_diff_json(frameIdx), 0, `frame_diff_json(${frameIdx}) failed`);
  const ptr = ex.anatomist_frame_diff_ptr();
  const len = ex.anatomist_frame_diff_len();
  assert.ok(ptr > 0 && len > 0);
  return JSON.parse(dec.decode(bytes().subarray(ptr, ptr + len)));
}

assert.equal(ex.anatomist_init(4096), 0);
assert.equal(execSql(0, "CREATE TABLE ledger(id INTEGER PRIMARY KEY, label TEXT);"), 0);
assert.equal(ex.anatomist_checkpoint(3), 0);
for (let r = 1; r <= 4; r++) {
  assert.equal(execSql(0, `BEGIN; INSERT INTO ledger VALUES (${r}, 'fault-row-${r}'); COMMIT;`), 0);
}
// Wasm32 32-bit overflow protection: u32::MAX frame & param must reject cleanly without trapping.
assert.notEqual(ex.anatomist_inject_fault(0, 0xffffffff, 0, 1), 0, "u32::MAX frame_index must fail");
assert.notEqual(ex.anatomist_inject_fault(0, 1, 0xffffffff, 1), 0, "u32::MAX param1 must fail");

// Torn sector on Frame 4 -> ChecksumMismatch + sector 7 diverges
assert.equal(ex.anatomist_inject_fault(1, 4, 4096 - 512, 0x00), 0, "inject 512B torn sector on F4");
const dTorn = readFrameDiff(4);
assert.equal(dTorn.status, "ChecksumMismatch");
assert.ok(dTorn.differing_bits > 0);
assert.equal(dTorn.sector_checkpoints[7].matches_baseline, false);

// Salt mismatch on Frame 3 -> Check #1 SaltMismatch with 0 differing checksum bits
assert.equal(ex.anatomist_inject_fault(3, 3, 1, 0), 0, "inject salt_1 ^= 1 on F3");
const dSalt = readFrameDiff(3);
assert.equal(dSalt.status, "SaltMismatch");
assert.equal(dSalt.salt_matches, false);
assert.equal(dSalt.differing_bits, 0);
assert.deepEqual(dSalt.salt_byte_xor, [0, 0, 0, 1, 0, 0, 0, 0]);

// Power cut recovers F1..F2 only (2 rows survive before F3 salt mismatch)
assert.equal(ex.anatomist_simulate_power_cut(0), 0);
assert.equal(execSql(0, "SELECT id FROM ledger ORDER BY id;"), 0);
assert.deepEqual(readSnapshot().last_query.rows, [["1"], ["2"]]);

// Test 6: 4-mode checkpoint_on(5, ...) across tip-pin, active-writer (B2), and SQLITE_LOCKED (6) (R4)
const seedFourRows = () => {
  assert.equal(ex.anatomist_init(4096), 0);
  assert.equal(execSql(0, "CREATE TABLE ledger(id INTEGER PRIMARY KEY, label TEXT);"), 0);
  assert.equal(ex.anatomist_checkpoint_on(5, 3), 0);
  for (let r = 1; r <= 4; r++) {
    assert.equal(execSql(0, `BEGIN; INSERT INTO ledger VALUES (${r}, 'c4-${r}'); COMMIT;`), 0);
  }
};

// Tip-pin: PASSIVE & FULL OK; RESTART & TRUNCATE SQLITE_BUSY with exact locks_busy=["READ1"]
for (const [mode, expectedRc, expectedBusy] of [[0, 0, []], [1, 0, []], [2, 5, ["READ1"]], [3, 5, ["READ1"]]]) {
  seedFourRows();
  assert.equal(execSql(1, "BEGIN; SELECT count(*) FROM ledger;"), 0);
  assert.equal(ex.anatomist_checkpoint_on(5, mode), expectedRc);
  const lc = readSnapshot().last_checkpoint;
  assert.equal(lc.conn_slot, 5);
  assert.deepEqual(lc.locks_busy, expectedBusy);
  assert.equal(lc.checkpointed_frames, 4);
}

// Active-writer (B2): FULL/RESTART/TRUNCATE downgrade to PASSIVE backfill (3/3, nBackfill 0->3, writes>0) then BUSY on WRITE
const seedActiveWriter = () => {
  assert.equal(ex.anatomist_init(4096), 0);
  assert.equal(execSql(0, "CREATE TABLE ledger(id INTEGER PRIMARY KEY, label TEXT);"), 0);
  assert.equal(ex.anatomist_checkpoint_on(5, 3), 0);
  for (let r = 1; r <= 3; r++) {
    assert.equal(execSql(0, `BEGIN; INSERT INTO ledger VALUES (${r}, 'aw-${r}'); COMMIT;`), 0);
  }
  assert.equal(execSql(0, "BEGIN IMMEDIATE; INSERT INTO ledger VALUES (99, 'open-write');"), 0);
};
seedActiveWriter();
assert.equal(ex.anatomist_checkpoint_on(5, 0), 0);
const awPassive = readSnapshot().last_checkpoint;
assert.equal(awPassive.n_backfill_after, 3);
assert.ok(awPassive.main_pages_written > 0);
for (const mode of [1, 2, 3]) {
  seedActiveWriter();
  assert.equal(ex.anatomist_checkpoint_on(5, mode), 5);
  const lc = readSnapshot().last_checkpoint;
  assert.equal(lc.busy, true);
  assert.deepEqual(lc.locks_busy, ["WRITE"]);
  assert.equal(lc.n_backfill_after, awPassive.n_backfill_after);
  assert.equal(lc.main_pages_written, awPassive.main_pages_written);
}

// SQLITE_LOCKED (6) on slot with open tx
assert.equal(execSql(5, "BEGIN; SELECT count(*) FROM ledger;"), 0);
assert.equal(ex.anatomist_checkpoint_on(5, 0), 6, "checkpoint_on open tx must return SQLITE_LOCKED (6)");
const lockedCkpt = readSnapshot().last_checkpoint;
assert.equal(lockedCkpt.locked, true);
assert.equal(lockedCkpt.frames_available, false);
assert.equal(lockedCkpt.log_frames, -1);
assert.equal(lockedCkpt.checkpointed_frames, -1);

// Test 7: Round-trip export + anatomist_import_arena (both .db + .wal AND .db-only with wal_ptr=0, wal_len=0)
function readArenaAll(file) {
  const len = ex.anatomist_arena_len(file) >>> 0;
  if (len === 0) return new Uint8Array(0);
  const ptr = ex.anatomist_alloc(len);
  assert.ok(ptr !== 0, `anatomist_alloc(${len}) returned null`);
  const rc = ex.anatomist_arena_read(file, 0, ptr, len);
  const copy = bytes().slice(ptr, ptr + len);
  ex.anatomist_dealloc(ptr, len);
  assert.equal(rc, 0, `arena_read(${file}) failed rc=${rc}`);
  return copy;
}

function importArenaPair(dbBuf, walBuf, recoverNow) {
  const dbPtr = ex.anatomist_alloc(dbBuf.length);
  assert.ok(dbPtr !== 0, `alloc db ${dbBuf.length} failed`);
  bytes().set(dbBuf, dbPtr);
  let walPtr = 0;
  if (walBuf.length > 0) {
    walPtr = ex.anatomist_alloc(walBuf.length);
    assert.ok(walPtr !== 0, `alloc wal ${walBuf.length} failed`);
    bytes().set(walBuf, walPtr);
  }
  try {
    return ex.anatomist_import_arena(dbPtr, dbBuf.length, walPtr, walBuf.length, recoverNow ? 1 : 0);
  } finally {
    if (walPtr !== 0) ex.anatomist_dealloc(walPtr, walBuf.length);
    ex.anatomist_dealloc(dbPtr, dbBuf.length);
  }
}

assert.equal(ex.anatomist_init(4096), 0);
assert.equal(execSql(0, "CREATE TABLE rt(id INTEGER PRIMARY KEY, note TEXT);"), 0);
assert.equal(ex.anatomist_checkpoint_on(5, 3), 0);
assert.equal(execSql(0, "BEGIN; INSERT INTO rt VALUES (1, 'in-wal'); COMMIT;"), 0);
const rtDb = readArenaAll(0);
const rtWal = readArenaAll(1);
assert.ok(rtDb.length >= 4096 && rtWal.length > 32);

// .db-only import with wal_ptr = 0, wal_len = 0 (proves zero null-slice UB in Rust WASM ABI!)
assert.equal(importArenaPair(rtDb, new Uint8Array(0), true), 0, "db-only import with null/0 WAL must succeed");
assert.equal(execSql(0, "SELECT count(*) FROM rt;"), 0);
assert.deepEqual(readSnapshot().last_query.rows, [["0"]]);

// Paired .db + .wal import with recovery
assert.equal(importArenaPair(rtDb, rtWal, true), 0, "paired .db+.wal import must succeed");
assert.equal(execSql(0, "SELECT note FROM rt WHERE id = 1;"), 0);
assert.deepEqual(readSnapshot().last_query.rows, [["in-wal"]]);

// CR1: Damaged .db that passes Phase 1 header checks swaps arena, returns 200 (IMPORT_RECOVERY_FAILED),
// sets recovered=false, records recovery_error, and clears stale prior last_checkpoint.
const damagedDb = rtDb.slice();
damagedDb[21] = 0;
damagedDb[22] = 0;
damagedDb[23] = 0;
assert.equal(ex.anatomist_checkpoint_on(5, 0), 0, "populate prior last_checkpoint");
assert.ok(readSnapshot().last_checkpoint !== null);
assert.equal(
  importArenaPair(damagedDb, new Uint8Array(0), true),
  200,
  "CR1: post-swap recovery failure must return distinct code 200 (not -2 pre-swap rejection)"
);
const sDamaged = readSnapshot();
assert.equal(sDamaged.main_db_len, damagedDb.length, "arena was swapped to damaged fixture");
assert.equal(sDamaged.wal_len, 0, "WAL arena was replaced with 0 B");
assert.equal(sDamaged.last_checkpoint, null, "stale prior last_checkpoint must be cleared on swap");
assert.equal(sDamaged.import_diagnostics.recovered, false, "recovered must be false when recovery fails");
assert.match(sDamaged.import_diagnostics.recovery_error || "", /not a database/i);

// Test 8 (R5 + F6): Near-4 MiB main.db + near-4 MiB -wal double-import stress test
assert.equal(ex.anatomist_init(4096), 0);
assert.equal(execSql(0, "CREATE TABLE stress(id INTEGER PRIMARY KEY, payload BLOB NOT NULL);"), 0);
assert.equal(ex.anatomist_checkpoint_on(5, 3), 0);
assert.equal(
  execSql(
    0,
    "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 1000) " +
    "INSERT INTO stress SELECT n, zeroblob(3900) FROM c;"
  ),
  0,
  "seed 1000 x 3900 B rows (~4 MiB main.db)"
);
assert.equal(ex.anatomist_checkpoint_on(5, 3), 0, "checkpoint 4 MiB table to main.db");
assert.equal(
  execSql(0, "UPDATE stress SET payload = CAST(printf('%.*c', 3900, 'X') AS BLOB) WHERE id <= 995;"),
  0,
  "dirty ~995 pages (~4 MiB -wal)"
);
const bigDb = readArenaAll(0);
const bigWal = readArenaAll(1);
assert.ok(bigDb.length >= 3_900_000 && bigDb.length <= 4_194_304, `expected ~4 MiB db, got ${bigDb.length}`);
assert.ok(bigWal.length >= 3_900_000 && bigWal.length <= 4_194_304, `expected ~4 MiB wal, got ${bigWal.length}`);

// F6: Assert rc == 0 on BOTH sequential imports with no WASM trap, and log high-water byteLength.
let highWaterBytes = ex.memory.buffer.byteLength;
const imp1Rc = importArenaPair(bigDb, bigWal, true);
highWaterBytes = Math.max(highWaterBytes, ex.memory.buffer.byteLength);
assert.equal(imp1Rc, 0, `First 4+4 MiB import must return rc=0 without trapping (got ${imp1Rc})`);

const imp2Rc = importArenaPair(bigDb, bigWal, true);
highWaterBytes = Math.max(highWaterBytes, ex.memory.buffer.byteLength);
assert.equal(imp2Rc, 0, `Second sequential 4+4 MiB import over live 4+4 MiB arena must return rc=0 without trapping (got ${imp2Rc})`);
assert.ok(highWaterBytes <= 67_108_864, `Linear memory high-water ${highWaterBytes} exceeded 64 MiB`);

assert.equal(execSql(0, "SELECT count(*) FROM stress;"), 0);
const sStress = readSnapshot();
assert.deepEqual(sStress.last_query.rows, [["1000"]]);
assert.equal(sStress.import_diagnostics.quick_check_ok, true);

console.log(JSON.stringify({
  ok: true,
  wasmBytes: wasmBytes.length,
  wasmKiB: Number((wasmBytes.length / 1024).toFixed(1)),
  recoveredRows: sRecovered.last_query.rows,
  busyBlockedTruncate: true,
  multiReaderSlotSharingVerified: true,
  faultDiffVerified: true,
  fourModeCheckpointVerified: true,
  stress4Plus4MiB: {
    dbBytes: bigDb.length,
    walBytes: bigWal.length,
    imp1Rc,
    imp2Rc,
    highWaterBytes,
    highWaterMiB: Number((highWaterBytes / (1024 * 1024)).toFixed(2)),
    recoveredRows: 1000,
    quickCheckOk: sStress.import_diagnostics.quick_check_ok,
  },
  walLenAfterRelease: ex.anatomist_arena_len(1),
}, null, 2));
