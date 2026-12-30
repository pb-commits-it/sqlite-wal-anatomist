import { ArenaFile, CheckpointMode, EngineSnapshot, ScenarioId } from "./types";
import { WalEngine } from "./wasm_bridge";

export interface ScenarioRunState {
  id: ScenarioId;
  title: string;
  banner: string;
  bannerAlert: boolean;
  recoveredRows: number | null;
  stagedFlipOffset: number | null;
  stagedFlipOrig: number | null;
  readerObservedRows: Record<number, number>;
  snapshot: EngineSnapshot;
}

function seedLedgerTable(engine: WalEngine): void {
  if (engine.init(4096) !== 0) {
    throw new Error("Failed to initialize SQLite 4096 B WAL arena");
  }
  const createRc = engine.execSql(
    0,
    "CREATE TABLE ledger (id INTEGER PRIMARY KEY, account TEXT NOT NULL, amount INTEGER NOT NULL);"
  );
  if (createRc !== 0) {
    throw new Error("Failed to create ledger schema");
  }
  engine.checkpoint(CheckpointMode.Truncate);
}

/**
 * Default scenario: 3 valid commits (F1..F3) + Conn B snapshot read (aReadMark[1]=3)
 * + tx4 (F4, staged 1-bit payload flip -> ChecksumMismatch) + tx5 (F5 -> AfterBreak).
 */
export function loadTornFrameScenario(engine: WalEngine): ScenarioRunState {
  seedLedgerTable(engine);

  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'treasury', 10000); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'escrow', 2500); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'clearing', 4200); COMMIT;");
  engine.execSql(1, "BEGIN; SELECT count(*) FROM ledger;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (4, 'torn-tx4', 9999); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (5, 'tail-tx5', 1200); COMMIT;");

  const cleanSnap = engine.snapshot();
  const f4 = cleanSnap.wal?.frames[3];
  let flipOffset: number | null = null;
  let origByte: number | null = null;
  if (f4) {
    flipOffset = f4.file_offset + 24 + 64;
    const raw = engine.readArenaSlice(ArenaFile.Wal, flipOffset, 1);
    if (raw.length === 1) {
      origByte = raw[0];
      engine.corruptByte(ArenaFile.Wal, flipOffset, origByte ^ 0x01);
    }
  }
  const snap = engine.snapshot();
  return {
    id: "torn-frame",
    title: "Torn Commit Power-Cut",
    banner:
      "Staged: 1-bit flip in Frame 4 (+0x" +
      (flipOffset ?? 0).toString(16) +
      ") · Click Simulate Power Cut to run walIndexRecover()",
    bannerAlert: true,
    recoveredRows: null,
    stagedFlipOffset: flipOffset,
    stagedFlipOrig: origByte,
    readerObservedRows: { 1: 3 },
    snapshot: snap,
  };
}

/**
 * Reader-pin scenario: Conn B holds an open transaction at Frame 1 while Conn A appends F2..F3.
 */
export function loadReaderPinScenario(engine: WalEngine): ScenarioRunState {
  seedLedgerTable(engine);

  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'treasury', 10000); COMMIT;");
  engine.execSql(1, "BEGIN; SELECT count(*) FROM ledger;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'escrow', 2500); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'clearing', 4200); COMMIT;");
  const ckptRc = engine.checkpoint(CheckpointMode.Truncate);
  const snap = engine.snapshot();
  const busy = ckptRc === 5 || Boolean(snap.last_checkpoint?.busy);
  return {
    id: "reader-pin",
    title: "Pinned Reader vs TRUNCATE",
    banner: busy
      ? `TRUNCATE blocked (SQLITE_BUSY) · R1 holds aReadMark[1]=${snap.shm?.ckpt_info.read_marks[1] ?? 1} · WAL stays ${snap.wal_len.toLocaleString()} B`
      : `Checkpoint rc=${ckptRc} · WAL=${snap.wal_len.toLocaleString()} B`,
    bannerAlert: busy,
    recoveredRows: null,
    stagedFlipOffset: null,
    stagedFlipOrig: null,
    readerObservedRows: { 1: 1 },
    snapshot: snap,
  };
}

/**
 * Multi-reader starvation scenario: R1..R3 occupy aReadMark[1..3] at F1..F3 while Conn A
 * commits F4..F5 (mxFrame=5) and PASSIVE backfills up to mxSafeFrame=1 (4 starved frames).
 */
export function loadMultiReaderScenario(engine: WalEngine): ScenarioRunState {
  seedLedgerTable(engine);

  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'treasury', 10000); COMMIT;");
  engine.execSql(1, "BEGIN; SELECT count(*) FROM ledger;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'escrow', 2500); COMMIT;");
  engine.execSql(2, "BEGIN; SELECT count(*) FROM ledger;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'clearing', 4200); COMMIT;");
  engine.execSql(3, "BEGIN; SELECT count(*) FROM ledger;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (4, 'settlement', 1800); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (5, 'reserve', 6400); COMMIT;");
  engine.checkpoint(CheckpointMode.Passive);

  const snap = engine.snapshot();
  const iso = snap.isolation;
  return {
    id: "multi-reader",
    title: "Multi-Reader Starvation (R1–R5)",
    banner:
      `Multi-reader starvation: mxFrame=${iso.mx_frame} · nBackfill=${iso.n_backfill} · mxSafe=${iso.mx_safe_frame} · ` +
      `${iso.starved_frames} starved frames (${iso.starved_frame_bytes.toLocaleString()} B)`,
    bannerAlert: iso.starved_frames > 0,
    recoveredRows: null,
    stagedFlipOffset: null,
    stagedFlipOrig: null,
    readerObservedRows: { 1: 1, 2: 2, 3: 3 },
    snapshot: snap,
  };
}

/**
 * Real SQLite checkpoint-cycle stale-salt tail scenario: commits F1..F5, runs PASSIVE
 * checkpoint (nBackfill=5), then commits 2 new rows so SQLite wraps to F1 with salt_1+1
 * and new salt_2 while leaving genuine stale-salt frames F3..F5 at the tail of -wal.
 */
export function loadStaleSaltScenario(engine: WalEngine): ScenarioRunState {
  seedLedgerTable(engine);

  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'gen0-tx1', 1000); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'gen0-tx2', 2000); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'gen0-tx3', 3000); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (4, 'gen0-tx4', 4000); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (5, 'gen0-tx5', 5000); COMMIT;");
  engine.checkpoint(CheckpointMode.Passive);
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (6, 'gen1-tx6', 6000); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (7, 'gen1-tx7', 7000); COMMIT;");

  const snap = engine.snapshot();
  return {
    id: "stale-salt",
    title: "Real Cycle Stale-Salt Tail",
    banner:
      `Checkpoint rollover: F1..F${snap.isolation.mx_frame} carry new salt_1 (0x${(snap.wal?.header.salt_1 ?? 0).toString(16).padStart(8, "0")}) ` +
      `· F${snap.wal?.first_invalid_frame ?? 3}..F${snap.wal?.frames.length ?? 5} are stale-salt tail frames (Check #1 halt)`,
    bannerAlert: true,
    recoveredRows: null,
    stagedFlipOffset: null,
    stagedFlipOrig: null,
    readerObservedRows: {},
    snapshot: snap,
  };
}

/**
 * Mid-frame truncation scenario: slices WAL mid-way through Frame 3.
 */
export function loadMidTruncateScenario(engine: WalEngine): ScenarioRunState {
  seedLedgerTable(engine);

  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'treasury', 10000); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'escrow', 2500); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'partial-tx3', 8800); COMMIT;");
  const walLen = engine.arenaLen(ArenaFile.Wal);
  const targetLen = Math.max(32, walLen - 1400);
  engine.truncateWal(targetLen);
  const snap = engine.snapshot();
  return {
    id: "mid-truncate",
    title: "Mid-Commit WAL Truncation",
    banner: `WAL truncated to ${snap.wal_len.toLocaleString()} B (${snap.wal?.trailing_bytes ?? 0} B partial frame tail) · Simulate Power Cut to recover`,
    bannerAlert: true,
    recoveredRows: null,
    stagedFlipOffset: null,
    stagedFlipOrig: null,
    readerObservedRows: {},
    snapshot: snap,
  };
}

export function runScenario(engine: WalEngine, id: ScenarioId): ScenarioRunState {
  if (id === "reader-pin") return loadReaderPinScenario(engine);
  if (id === "multi-reader") return loadMultiReaderScenario(engine);
  if (id === "stale-salt") return loadStaleSaltScenario(engine);
  if (id === "mid-truncate") return loadMidTruncateScenario(engine);
  return loadTornFrameScenario(engine);
}

export function executePowerCutRecovery(engine: WalEngine, prev: ScenarioRunState): ScenarioRunState {
  const cutRc = engine.simulatePowerCut(0);
  if (cutRc !== 0) {
    const snap = engine.snapshot();
    const err = snap.import_diagnostics?.recovery_error ?? snap.last_error ?? `rc=${cutRc}`;
    return {
      ...prev,
      banner: `Power-cut recovery failed: ${err}`,
      bannerAlert: true,
      recoveredRows: null,
      readerObservedRows: {},
      snapshot: snap,
    };
  }
  engine.execSql(0, "SELECT id, account, amount FROM ledger ORDER BY id;");
  const snap = engine.snapshot();
  const rowCount = snap.last_query.rows.length;
  const haltFrame = snap.wal?.first_invalid_frame;
  const lastCommit = snap.wal?.last_valid_commit_frame ?? 0;
  const detail = haltFrame
    ? `walIndexRecover() halted at Frame ${haltFrame} · Replayed F1..F${lastCommit} · ${rowCount} committed rows recovered`
    : `walIndexRecover() recovered ${rowCount} committed rows · mxFrame=${snap.shm?.header_0.mx_frame ?? 0}`;
  return {
    ...prev,
    banner: detail,
    bannerAlert: Boolean(haltFrame),
    recoveredRows: rowCount,
    readerObservedRows: {},
    snapshot: snap,
  };
}
