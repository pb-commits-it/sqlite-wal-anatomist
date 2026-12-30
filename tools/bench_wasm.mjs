import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WASM_PATH = path.resolve(process.argv[2] || "dist/wal_anatomist.wasm");
const METRICS_PATH = path.resolve("web/dist/bundle-metrics.json");
const SAMPLE_DB_PATH = path.join(REPO_ROOT, "crates", "wal-anatomist-wasm", "tests", "fixtures", "sample.db");
const SAMPLE_WAL_PATH = path.join(REPO_ROOT, "crates", "wal-anatomist-wasm", "tests", "fixtures", "sample.db-wal");
const wasmBytes = fs.readFileSync(WASM_PATH);
const sampleDb = fs.readFileSync(SAMPLE_DB_PATH);
const sampleWal = fs.readFileSync(SAMPLE_WAL_PATH);
const enc = new TextEncoder();

function makeWasi(getMem) {
  const view = () => new DataView(getMem().buffer);
  return {
    wasi_snapshot_preview1: {
      args_sizes_get: (a, b) => { view().setUint32(a, 0, true); view().setUint32(b, 0, true); return 0; },
      args_get: () => 0,
      environ_sizes_get: (a, b) => { view().setUint32(a, 0, true); view().setUint32(b, 0, true); return 0; },
      environ_get: () => 0,
      clock_time_get: (_id, _p, out) => { view().setBigUint64(out, BigInt(Date.now()) * 1_000_000n, true); return 0; },
      random_get: () => 0,
      fd_write: (_f, iovs, len, out) => {
        let t = 0;
        const dv = view();
        for (let i = 0; i < len; i++) t += dv.getUint32(iovs + i * 8 + 4, true);
        dv.setUint32(out, t, true);
        return 0;
      },
      fd_read: (_f, _i, _l, out) => { view().setUint32(out, 0, true); return 0; },
      fd_close: () => 0,
      fd_seek: (_f, _o, _w, out) => { view().setBigUint64(out, 0n, true); return 0; },
      fd_fdstat_get: () => 8,
      fd_prestat_get: () => 8,
      fd_prestat_dir_name: () => 8,
      proc_exit: (c) => { throw new Error(`proc_exit(${c})`); },
      sched_yield: () => 0,
    },
  };
}

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  return { n: sorted.length, p50Ms: Number(p50.toFixed(3)), p95Ms: Number(p95.toFixed(3)), minMs: Number(sorted[0].toFixed(3)), maxMs: Number(sorted[sorted.length - 1].toFixed(3)) };
}

function execSql(ex, slot, sql) {
  const raw = enc.encode(sql);
  const ptr = ex.anatomist_alloc(raw.length);
  new Uint8Array(ex.memory.buffer).set(raw, ptr);
  const rc = ex.anatomist_exec_sql(slot, ptr, raw.length);
  ex.anatomist_dealloc(ptr, raw.length);
  if (rc !== 0) throw new Error(`SQL failed rc=${rc}`);
}

const initTimes = [];
let sharedEx = null;
for (let i = 0; i < 20; i++) {
  let mem;
  const t0 = performance.now();
  const { instance } = await WebAssembly.instantiate(wasmBytes, makeWasi(() => mem));
  mem = instance.exports.memory;
  instance.exports.anatomist_init(4096);
  initTimes.push(performance.now() - t0);
  sharedEx = instance.exports;
}

const recover5Times = [];
const recover50Times = [];
const commitTimes = [];
const fourModeTimes = [];
const fixtureImportTimes = [];

for (let i = 0; i < 20; i++) {
  sharedEx.anatomist_init(4096);
  execSql(sharedEx, 0, "CREATE TABLE ledger(id INTEGER PRIMARY KEY, account TEXT, amount INT);");
  sharedEx.anatomist_checkpoint(3);
  for (let r = 1; r <= 5; r++) {
    const tc0 = performance.now();
    execSql(sharedEx, 0, `BEGIN; INSERT INTO ledger VALUES (${r}, 'acct-${r}', ${r * 100}); COMMIT;`);
    commitTimes.push(performance.now() - tc0);
  }
  const f4Off = 32 + 3 * 4120 + 24 + 64;
  const ptr = sharedEx.anatomist_alloc(1);
  sharedEx.anatomist_arena_read(1, f4Off, ptr, 1);
  const orig = new Uint8Array(sharedEx.memory.buffer)[ptr];
  sharedEx.anatomist_dealloc(ptr, 1);
  sharedEx.anatomist_corrupt_byte(1, f4Off, orig ^ 0x01);

  const tr0 = performance.now();
  sharedEx.anatomist_simulate_power_cut(0);
  recover5Times.push(performance.now() - tr0);
}

for (let i = 0; i < 20; i++) {
  sharedEx.anatomist_init(4096);
  execSql(sharedEx, 0, "CREATE TABLE ledger(id INTEGER PRIMARY KEY, account TEXT, amount INT);");
  sharedEx.anatomist_checkpoint(3);
  for (let r = 1; r <= 50; r++) {
    execSql(sharedEx, 0, `BEGIN; INSERT INTO ledger VALUES (${r}, 'acct-${r}', ${r * 10}); COMMIT;`);
  }
  const tr0 = performance.now();
  sharedEx.anatomist_simulate_power_cut(0);
  recover50Times.push(performance.now() - tr0);
}

// v0.2 benchmark 1: full 4-mode side-by-side checkpoint comparator (n = 20)
for (let i = 0; i < 20; i++) {
  const t0 = performance.now();
  for (const mode of [0, 1, 2, 3]) {
    sharedEx.anatomist_init(4096);
    execSql(sharedEx, 0, "CREATE TABLE ledger(id INTEGER PRIMARY KEY, account TEXT, amount INT);");
    sharedEx.anatomist_checkpoint_on(5, 3);
    for (let r = 1; r <= 4; r++) {
      execSql(sharedEx, 0, `BEGIN; INSERT INTO ledger VALUES (${r}, 'cmp-${r}', ${r * 50}); COMMIT;`);
    }
    execSql(sharedEx, 1, "BEGIN; SELECT count(*) FROM ledger;");
    sharedEx.anatomist_checkpoint_on(5, mode);
  }
  fourModeTimes.push(performance.now() - t0);
}

// v0.2 benchmark 2: local fixture import + walIndexRecover() + quick_check (n = 20)
for (let i = 0; i < 20; i++) {
  const dbPtr = sharedEx.anatomist_alloc(sampleDb.length);
  const walPtr = sharedEx.anatomist_alloc(sampleWal.length);
  new Uint8Array(sharedEx.memory.buffer).set(sampleDb, dbPtr);
  new Uint8Array(sharedEx.memory.buffer).set(sampleWal, walPtr);
  const t0 = performance.now();
  const rc = sharedEx.anatomist_import_arena(dbPtr, sampleDb.length, walPtr, sampleWal.length, 1);
  fixtureImportTimes.push(performance.now() - t0);
  sharedEx.anatomist_dealloc(walPtr, sampleWal.length);
  sharedEx.anatomist_dealloc(dbPtr, sampleDb.length);
  if (rc !== 0) throw new Error(`fixture import failed rc=${rc}`);
}

const bundleMetrics = fs.existsSync(METRICS_PATH) ? JSON.parse(fs.readFileSync(METRICS_PATH, "utf8")) : null;
console.log(JSON.stringify({
  measuredAtUtc: new Date().toISOString(),
  hostCpu: os.cpus()[0]?.model || "unknown",
  cpuCores: os.cpus().length,
  nodeVersion: process.version,
  gpu: "not measured (CPU only)",
  bundleMetrics,
  coldInstantiateAndInit: stats(initTimes),
  singleCommitAndDecode: stats(commitTimes),
  powerCutRecover5FramesTorn: stats(recover5Times),
  powerCutRecover50Frames: stats(recover50Times),
  fourModeCheckpointCompare: stats(fourModeTimes),
  fixtureImportAndRecover: stats(fixtureImportTimes),
}, null, 2));
