import { HexLoupeState } from "./render_hex";
import { CheckpointComparisonReport, CheckpointDiffEntry, CheckpointMatrixRow } from "./render_shm";
import { executePowerCutRecovery, ScenarioRunState } from "./scenarios";
import { ArenaFile, CheckpointMode, CheckpointResult, CkptPresetId, EngineSnapshot, FaultKind, ScenarioId } from "./types";
import { decodeBase64, encodeBase64Chunked, IMPORT_RECOVERY_FAILED, WalEngine } from "./wasm_bridge";

export interface ControllerCtx {
  engine: WalEngine;
  hex: HexLoupeState;
  getState: () => ScenarioRunState;
  setState: (s: ScenarioRunState) => void;
  setSelectedFrame: (idx: number) => void;
  focusWalFrame: (idx: number) => void;
  setScrubIndex: (idx: number) => void;
  setLastDiff: (d: CheckpointDiffEntry | null) => void;
  setComparison: (c: CheckpointComparisonReport | null) => void;
  resetToScenario: (id: ScenarioId) => void;
  renderAll: () => void;
  renderScrubOnly: (idx: number) => void;
}

/**
 * F1: Prefer idle dedicated checkpointer slot 5; fall back to idle slot 0 when R5 is pinned;
 * if both slot 5 and slot 0 hold open transactions, run on slot 5 so SQLITE_LOCKED (6) surfaces cleanly.
 */
function pickCheckpointerSlot(snap: EngineSnapshot): { slot: number; note: string } {
  if (!snap.conn_in_tx[5]) {
    return { slot: 5, note: "slot 5 (idle checkpointer)" };
  }
  if (!snap.conn_in_tx[0]) {
    return { slot: 0, note: "slot 0 (fallback while R5 pinned)" };
  }
  return { slot: 5, note: "slot 5 (open tx -> SQLITE_LOCKED)" };
}

function setupCheckpointPreset(engine: WalEngine, preset: CkptPresetId): {
  title: string;
  lesson: string;
  observedRows: Record<number, number>;
} {
  engine.init(4096);
  engine.execSql(
    0,
    "CREATE TABLE ledger (id INTEGER PRIMARY KEY, account TEXT NOT NULL, amount INTEGER NOT NULL);"
  );
  engine.checkpointOn(5, CheckpointMode.Truncate);

  if (preset === "mid-pin") {
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'treasury', 10000); COMMIT;");
    engine.execSql(1, "BEGIN; SELECT count(*) FROM ledger;");
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'escrow', 2500); COMMIT;");
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'clearing', 4200); COMMIT;");
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (4, 'settlement', 1800); COMMIT;");
    return {
      title: "Mid-WAL Reader Pin (R1 @ F1, mxFrame=4)",
      lesson:
        "nBackfill horizon advances to 1/4 (0 main.db writes because page 2's newest version is past mxSafeFrame=1); FULL/RESTART/TRUNCATE return SQLITE_BUSY on READ1.",
      observedRows: { 1: 1 },
    };
  }
  if (preset === "tip-pin") {
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'treasury', 10000); COMMIT;");
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'escrow', 2500); COMMIT;");
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'clearing', 4200); COMMIT;");
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (4, 'settlement', 1800); COMMIT;");
    engine.execSql(1, "BEGIN; SELECT count(*) FROM ledger;");
    return {
      title: "Tip-Pinned Reader (R1 @ F4 == mxFrame)",
      lesson:
        "Textbook split: PASSIVE & FULL cover 4/4 and return SQLITE_OK, while RESTART & TRUNCATE return SQLITE_BUSY on READ1 (cannot reset/truncate while R1 reads WAL).",
      observedRows: { 1: 4 },
    };
  }
  if (preset === "active-writer") {
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'treasury', 10000); COMMIT;");
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'escrow', 2500); COMMIT;");
    engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'clearing', 4200); COMMIT;");
    engine.execSql(0, "BEGIN IMMEDIATE; INSERT INTO ledger VALUES (4, 'uncommitted-write', 999);");
    return {
      title: "Active Uncommitted Writer (Conn A holds WRITE)",
      lesson:
        "FULL, RESTART, and TRUNCATE downgrade to PASSIVE backfill (same nBackfill 0 -> 3 and main.db writes), then return SQLITE_BUSY on WRITE before reader-drain or WAL reset.",
      observedRows: {},
    };
  }
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (1, 'treasury', 10000); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (2, 'escrow', 2500); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (3, 'clearing', 4200); COMMIT;");
  engine.execSql(0, "BEGIN; INSERT INTO ledger VALUES (4, 'settlement', 1800); COMMIT;");
  return {
    title: "Idle Clean WAL (no readers or writers)",
    lesson:
      "PASSIVE, FULL, and RESTART cover 4/4 while keeping -wal preallocated (16,512 B); only TRUNCATE shrinks -wal to 0 B (0/0, nBackfill=0).",
    observedRows: {},
  };
}

function describeModeBehavior(preset: CkptPresetId, modeLabel: string, r: CheckpointResult): string {
  if (r.locked) return "Blocked by open tx on checkpointer slot (SQLITE_LOCKED).";
  if (preset === "active-writer") {
    if (!r.busy) {
      return `Backfilled without WRITE lock (${r.checkpointed_frames}/${r.log_frames} covered, ${r.main_pages_written} main.db write).`;
    }
    return `Downgraded to PASSIVE backfill (${r.checkpointed_frames}/${r.log_frames} covered, ${r.main_pages_written} main.db write), then SQLITE_BUSY on WRITE.`;
  }
  if (preset === "mid-pin") {
    return r.busy
      ? `Stopped at mxSafeFrame=${r.n_backfill_after} (${r.main_pages_written} main.db writes); SQLITE_BUSY waiting on READ1.`
      : `nBackfill horizon covered ${r.checkpointed_frames}/${r.log_frames} (${r.main_pages_written} main.db writes); returned OK.`;
  }
  if (preset === "tip-pin") {
    return r.busy
      ? `Covered ${r.checkpointed_frames}/${r.log_frames} (${r.main_pages_written} main.db write), then SQLITE_BUSY on READ1 before reset/truncate.`
      : `Covered ${r.checkpointed_frames}/${r.log_frames} (${r.main_pages_written} main.db write); tip reader did not block ${modeLabel}.`;
  }
  if (r.wal_truncated) {
    return `Backfilled (${r.main_pages_written} main.db write) and truncated -wal to 0 B.`;
  }
  return `Covered ${r.checkpointed_frames}/${r.log_frames} (${r.main_pages_written} main.db write); -wal stays preallocated (${r.wal_len_after.toLocaleString()} B).`;
}

export function bindControls(ctx: ControllerCtx): void {
  const { engine, hex } = ctx;

  const runCheckpointDiff = (mode: CheckpointMode, modeLabel: string) => {
    const before = ctx.getState().snapshot;
    const chosen = pickCheckpointerSlot(before);
    const rc = engine.checkpointOn(chosen.slot, mode);
    const after = engine.snapshot();
    const lc = after.last_checkpoint;
    const locked = rc === 6 || Boolean(lc?.locked);
    const busy = !locked && (rc === 5 || Boolean(lc?.busy));
    const framesAvailable = lc ? lc.frames_available : !locked;
    const marks = after.shm
      ? "[" + after.shm.ckpt_info.read_marks.map((m) => (m === 0xffffffff ? "UNUSED" : String(m))).join(", ") + "]"
      : "unmapped";
    const diff: CheckpointDiffEntry = {
      modeLabel,
      connSlot: chosen.slot,
      slotNote: chosen.note,
      rc,
      busy,
      locked,
      framesAvailable,
      walBefore: lc?.wal_len_before ?? before.wal_len,
      walAfter: lc?.wal_len_after ?? after.wal_len,
      nBackfillBefore: lc?.n_backfill_before ?? before.shm?.ckpt_info.n_backfill ?? 0,
      nBackfillAfter: lc?.n_backfill_after ?? after.shm?.ckpt_info.n_backfill ?? 0,
      logFrames: lc?.log_frames ?? 0,
      ckptFrames: lc?.checkpointed_frames ?? 0,
      mainPagesWritten: lc?.main_pages_written ?? 0,
      walTruncated: Boolean(lc?.wal_truncated),
      locksAcquired: lc?.locks_acquired ?? [],
      locksBusy: lc?.locks_busy ?? [],
      pinnedMarks: marks,
    };
    ctx.setLastDiff(diff);
    const ratio = diff.framesAvailable ? `${diff.ckptFrames}/${diff.logFrames}` : "—";
    const banner = locked
      ? `${modeLabel} SQLITE_LOCKED (6 · slot ${chosen.slot} has open tx) · nBackfill=${diff.nBackfillAfter}`
      : busy
        ? `${modeLabel} blocked (SQLITE_BUSY · ${diff.locksBusy.join(", ") || "lock"}) · covered ${ratio} (${diff.mainPagesWritten} main.db writes) · WAL ${after.wal_len.toLocaleString()} B`
        : `${modeLabel} SQLITE_OK · covered ${ratio} (${diff.mainPagesWritten} main.db writes) · WAL=${after.wal_len.toLocaleString()} B`;
    ctx.setState({
      ...ctx.getState(),
      banner,
      bannerAlert: busy || locked,
      snapshot: after,
    });
    ctx.setScrubIndex(Math.max(0, after.vfs_events.length - 1));
    ctx.renderAll();
  };

  document.getElementById("btn-power-cut")?.addEventListener("click", () => {
    const next = executePowerCutRecovery(engine, ctx.getState());
    hex.undoStack = [];
    hex.stagedWalOffset = null;
    hex.note = "Power cut completed — prior byte undo history cleared.";
    ctx.setState(next);
    const targetFrameIdx =
      next.snapshot.wal?.first_invalid_frame ?? next.snapshot.wal?.last_valid_commit_frame ?? 1;
    const targetFrame = next.snapshot.wal?.frames.find((x) => x.index === targetFrameIdx);
    if (hex.arena === ArenaFile.Wal) {
      hex.windowStart = targetFrame ? targetFrame.file_offset : 0;
      hex.activeSpanField = targetFrame ? `f${targetFrame.index}.cksum` : "wal.magic";
    }
    ctx.setSelectedFrame(targetFrame ? targetFrame.index : 1);
    ctx.setScrubIndex(Math.max(0, next.snapshot.vfs_events.length - 1));
    ctx.renderAll();
  });
  document.getElementById("btn-reset-scenario")?.addEventListener("click", () => ctx.resetToScenario(ctx.getState().id));
  const scenarioSelect = document.getElementById("scenario-select") as HTMLSelectElement | null;
  scenarioSelect?.addEventListener("change", () => ctx.resetToScenario((scenarioSelect.value as ScenarioId) || "torn-frame"));

  document.getElementById("hex-arena-wal")?.addEventListener("click", () => { hex.arena = ArenaFile.Wal; hex.windowStart = 0; hex.note = ""; ctx.renderAll(); });
  document.getElementById("hex-arena-main")?.addEventListener("click", () => { hex.arena = ArenaFile.MainDb; hex.windowStart = 0; hex.note = ""; ctx.renderAll(); });
  document.getElementById("hex-arena-shm")?.addEventListener("click", () => { hex.arena = ArenaFile.Shm; hex.windowStart = 0; hex.note = ""; ctx.renderAll(); });
  document.getElementById("btn-hex-prev")?.addEventListener("click", () => { hex.windowStart = Math.max(0, hex.windowStart - 128); ctx.renderAll(); });
  document.getElementById("btn-hex-next")?.addEventListener("click", () => { hex.windowStart += 128; ctx.renderAll(); });
  document.getElementById("btn-unlock-db")?.addEventListener("click", () => { hex.dbWriteUnlocked = !hex.dbWriteUnlocked; hex.note = ""; ctx.renderAll(); });

  document.getElementById("btn-hex-undo")?.addEventListener("click", () => {
    const rec = hex.undoStack.pop();
    if (!rec) return;
    if (engine.corruptByte(rec.file, rec.offset, rec.prevVal) === 0) {
      if (rec.file === ArenaFile.Wal && hex.stagedWalOffset === rec.offset) {
        hex.stagedWalOffset = null;
      }
      hex.note = `Reverted byte +0x${rec.offset.toString(16)} back to 0x${rec.prevVal.toString(16).padStart(2, "0")}`;
      ctx.setState({ ...ctx.getState(), snapshot: engine.snapshot() });
    } else {
      hex.note = `Could not revert byte +0x${rec.offset.toString(16)} (arena length changed).`;
    }
    ctx.renderAll();
  });

  const flipFrameSelect = document.getElementById("flip-frame-select") as HTMLSelectElement | null;
  flipFrameSelect?.addEventListener("change", () => {
    const fIdx = Number(flipFrameSelect.value);
    if (Number.isInteger(fIdx) && fIdx >= 1) {
      ctx.focusWalFrame(fIdx);
    }
  });

  document.getElementById("btn-flip-frame")?.addEventListener("click", () => {
    const sel = document.getElementById("flip-frame-select") as HTMLSelectElement | null;
    const fIdx = Number(sel?.value || 1);
    const f = ctx.getState().snapshot.wal?.frames.find((x) => x.index === fIdx);
    if (!f) return;
    const off = f.file_offset + 24 + 64;
    const cur = engine.readArenaSlice(ArenaFile.Wal, off, 1);
    if (cur.length === 1 && engine.corruptByte(ArenaFile.Wal, off, cur[0] ^ 0x01) === 0) {
      hex.undoStack.push({ file: ArenaFile.Wal, offset: off, prevVal: cur[0], nextVal: cur[0] ^ 0x01 });
      hex.arena = ArenaFile.Wal;
      hex.windowStart = f.file_offset;
      hex.activeSpanField = `f${fIdx}.payload`;
      hex.note = `Flipped 1 bit in Frame ${fIdx} (+0x${off.toString(16)})`;
      ctx.setState({ ...ctx.getState(), banner: `Flipped 1 bit in Frame ${fIdx} · ChecksumMismatch live`, bannerAlert: true, snapshot: engine.snapshot() });
      ctx.renderAll();
    }
  });

  const targetFrameIndex = (): number => {
    const sel = document.getElementById("flip-frame-select") as HTMLSelectElement | null;
    const fIdx = Number(sel?.value || 1);
    return Number.isInteger(fIdx) && fIdx >= 1 ? fIdx : 1;
  };

  document.getElementById("btn-inject-torn")?.addEventListener("click", () => {
    const fIdx = targetFrameIndex();
    const cur = ctx.getState();
    const wal = cur.snapshot.wal;
    const f = wal?.frames.find((x) => x.index === fIdx);
    if (!wal || !f) return;
    const prefix = Math.max(0, wal.header.page_size - 512);
    let fill = 0x00;
    let rc = engine.injectFault(FaultKind.TornSector, fIdx, prefix, fill);
    if (rc !== 0) {
      fill = 0xff;
      rc = engine.injectFault(FaultKind.TornSector, fIdx, prefix, fill);
    }
    const nextSnap = engine.snapshot();
    if (rc === 0) {
      hex.undoStack = [];
      hex.arena = ArenaFile.Wal;
      hex.windowStart = f.file_offset + 24 + prefix;
      hex.activeSpanField = `f${fIdx}.payload`;
      hex.note = `Injected 512 B torn sector (0x${fill.toString(16).padStart(2, "0")}) in Frame ${fIdx} (+0x${(f.file_offset + 24 + prefix).toString(16)})`;
      ctx.setState({
        ...cur,
        banner: `Injected 512 B torn sector in Frame ${fIdx} · Check #3 ChecksumMismatch live`,
        bannerAlert: true,
        snapshot: nextSnap,
      });
      ctx.setScrubIndex(Math.max(0, nextSnap.vfs_events.length - 1));
      ctx.renderAll();
    }
  });

  document.getElementById("btn-inject-salt")?.addEventListener("click", () => {
    const fIdx = targetFrameIndex();
    const cur = ctx.getState();
    const f = cur.snapshot.wal?.frames.find((x) => x.index === fIdx);
    if (!f) return;
    const rc = engine.injectFault(FaultKind.SaltMismatch, fIdx, 1, 0);
    const nextSnap = engine.snapshot();
    if (rc === 0) {
      hex.undoStack = [];
      hex.arena = ArenaFile.Wal;
      hex.windowStart = f.file_offset;
      hex.activeSpanField = `f${fIdx}.salts`;
      hex.note = `Injected salt_1 ^= 1 in Frame ${fIdx} (+0x${(f.file_offset + 8).toString(16)}) — checksum untouched, Check #1 halts recovery`;
      ctx.setState({
        ...cur,
        banner: `Injected salt_1 ^= 1 in Frame ${fIdx} · Check #1 SaltMismatch live (rolling checksum still matches)`,
        bannerAlert: true,
        snapshot: nextSnap,
      });
      ctx.setScrubIndex(Math.max(0, nextSnap.vfs_events.length - 1));
      ctx.renderAll();
    }
  });

  document.getElementById("btn-inject-zero-pg")?.addEventListener("click", () => {
    const fIdx = targetFrameIndex();
    const cur = ctx.getState();
    const f = cur.snapshot.wal?.frames.find((x) => x.index === fIdx);
    if (!f) return;
    const rc = engine.injectFault(FaultKind.ZeroPage, fIdx, 0, 0);
    const nextSnap = engine.snapshot();
    if (rc === 0) {
      hex.undoStack = [];
      hex.arena = ArenaFile.Wal;
      hex.windowStart = f.file_offset;
      hex.activeSpanField = `f${fIdx}.page_no`;
      hex.note = `Zeroed page_no in Frame ${fIdx} (+0x${f.file_offset.toString(16)}) — Check #2 halts walDecodeFrame`;
      ctx.setState({
        ...cur,
        banner: `Zeroed page_no in Frame ${fIdx} · Check #2 ZeroPage halt live`,
        bannerAlert: true,
        snapshot: nextSnap,
      });
      ctx.setScrubIndex(Math.max(0, nextSnap.vfs_events.length - 1));
      ctx.renderAll();
    }
  });

  document.getElementById("btn-truncate-mid")?.addEventListener("click", () => {
    const curLen = engine.arenaLen(ArenaFile.Wal);
    if (curLen <= 32) return;
    const cut = Math.max(32, curLen - 1400);
    if (engine.truncateWal(cut) === 0) {
      const nextSnap = engine.snapshot();
      ctx.setState({ ...ctx.getState(), banner: `Truncated -wal to ${cut.toLocaleString()} B (${nextSnap.wal?.trailing_bytes ?? 0} B partial frame)`, bannerAlert: true, snapshot: nextSnap });
      ctx.renderAll();
    }
  });

  document.getElementById("btn-pin-reader")?.addEventListener("click", () => {
    engine.execSql(1, "BEGIN; SELECT count(*) FROM ledger;");
    const after = engine.snapshot();
    const rowCount = Number(after.last_query.rows[0]?.[0] ?? 0);
    const cur = ctx.getState();
    ctx.setState({
      ...cur,
      readerObservedRows: { ...cur.readerObservedRows, 1: rowCount },
      banner: `R1 pinned active read snapshot (${rowCount} ${rowCount === 1 ? "row" : "rows"})`,
      bannerAlert: false,
      snapshot: after,
    });
    ctx.renderAll();
  });
  document.getElementById("btn-ckpt-passive")?.addEventListener("click", () => runCheckpointDiff(CheckpointMode.Passive, "PASSIVE"));
  document.getElementById("btn-ckpt-full")?.addEventListener("click", () => runCheckpointDiff(CheckpointMode.Full, "FULL"));
  document.getElementById("btn-ckpt-restart")?.addEventListener("click", () => runCheckpointDiff(CheckpointMode.Restart, "RESTART"));
  document.getElementById("btn-ckpt-truncate")?.addEventListener("click", () => runCheckpointDiff(CheckpointMode.Truncate, "TRUNCATE"));

  document.getElementById("btn-compare-all-ckpt")?.addEventListener("click", () => {
    const presetSel = document.getElementById("ckpt-preset-select") as HTMLSelectElement | null;
    const raw = presetSel?.value || "tip-pin";
    const preset: CkptPresetId =
      raw === "mid-pin" || raw === "tip-pin" || raw === "active-writer" || raw === "idle-clean"
        ? raw
        : "tip-pin";

    const modes: [CheckpointMode, string][] = [
      [CheckpointMode.Passive, "PASSIVE"],
      [CheckpointMode.Full, "FULL"],
      [CheckpointMode.Restart, "RESTART"],
      [CheckpointMode.Truncate, "TRUNCATE"],
    ];

    const rows: CheckpointMatrixRow[] = [];
    let meta = { title: "", lesson: "", observedRows: {} as Record<number, number> };
    for (const [mode, label] of modes) {
      meta = setupCheckpointPreset(engine, preset);
      engine.checkpointOn(5, mode);
      const after = engine.snapshot();
      if (after.last_checkpoint) {
        rows.push({
          modeLabel: label,
          result: after.last_checkpoint,
          behavior: describeModeBehavior(preset, label, after.last_checkpoint),
        });
      }
    }

    // Restore clean pre-checkpoint preset state so hero strip & SHM table stay synchronized.
    meta = setupCheckpointPreset(engine, preset);
    const cleanSnap = engine.snapshot();
    hex.undoStack = [];
    hex.stagedWalOffset = null;
    hex.arena = ArenaFile.Wal;
    hex.windowStart = 0;
    hex.note = `Loaded comparator preset: ${meta.title}`;

    ctx.setComparison({
      preset,
      presetTitle: meta.title,
      lesson: meta.lesson,
      rows,
    });
    ctx.setLastDiff(null);
    ctx.setState({
      ...ctx.getState(),
      readerObservedRows: meta.observedRows,
      banner: `Compared all 4 checkpoint modes on "${meta.title}" (pre-checkpoint state restored)`,
      bannerAlert: preset !== "idle-clean",
      snapshot: cleanSnap,
    });
    ctx.setSelectedFrame(1);
    ctx.setScrubIndex(Math.max(0, cleanSnap.vfs_events.length - 1));
    ctx.renderAll();
  });
  document.getElementById("btn-release-reader")?.addEventListener("click", () => {
    engine.execSql(1, "COMMIT;");
    const after = engine.snapshot();
    const cur = ctx.getState();
    const nextRows = { ...cur.readerObservedRows };
    delete nextRows[1];
    ctx.setState({
      ...cur,
      readerObservedRows: nextRows,
      banner: "R1 committed · Reader pin released — TRUNCATE can now reclaim -wal if no other readers hold marks",
      bannerAlert: false,
      snapshot: after,
    });
    ctx.renderAll();
  });

  document.getElementById("btn-writer-append")?.addEventListener("click", () => {
    const rc = engine.execSql(
      0,
      "BEGIN; INSERT INTO ledger VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM ledger), 'live-tx', 1500); COMMIT;"
    );
    const after = engine.snapshot();
    const iso = after.isolation;
    ctx.setState({
      ...ctx.getState(),
      banner:
        rc === 0
          ? `Conn A committed next row · mxFrame=${iso.mx_frame} · nBackfill=${iso.n_backfill} · mxSafe=${iso.mx_safe_frame}`
          : `Conn A commit failed: ${after.last_error ?? `rc=${rc}`}`,
      bannerAlert: rc !== 0 || iso.starved_frames > 0,
      snapshot: after,
    });
    ctx.setScrubIndex(Math.max(0, after.vfs_events.length - 1));
    ctx.renderAll();
  });

  document.getElementById("reader-sim-grid")?.addEventListener("click", (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest<HTMLButtonElement>("button[data-reader-action]");
    if (!btn || btn.disabled) return;
    const action = btn.dataset.readerAction;
    const slot = Number(btn.dataset.readerSlot || 0);
    if (!Number.isInteger(slot) || slot < 1 || slot > 5) return;

    const cur = ctx.getState();
    const beforeReader = cur.snapshot.isolation.readers[slot];
    const probesBefore = beforeReader?.shm_busy_probes ?? 0;

    if (action === "pin") {
      const rc = engine.execSql(slot, "BEGIN; SELECT count(*) FROM ledger;");
      const after = engine.snapshot();
      const r = after.isolation.readers[slot];
      const rowCount = Number(after.last_query.rows[0]?.[0] ?? 0);
      const probesDelta = (r?.shm_busy_probes ?? 0) - probesBefore;
      const nextRows = rc === 0 ? { ...cur.readerObservedRows, [slot]: rowCount } : cur.readerObservedRows;

      let banner: string;
      let alert = rc !== 0;
      if (rc !== 0) {
        banner = `R${slot} pin failed (rc=${rc}, ext=${after.last_extended_rc}): ${after.last_error ?? "error"}`;
      } else if (r?.read_mark_slot === 0) {
        banner = `R${slot} pinned main.db via READ0 (${rowCount} ${rowCount === 1 ? "row" : "rows"}) — allows TRUNCATE while nBackfill == mxFrame`;
      } else if (
        r &&
        r.read_mark_slot !== null &&
        r.snapshot_frame !== null &&
        r.read_mark_frame !== null &&
        r.snapshot_frame !== r.read_mark_frame
      ) {
        banner =
          `R${slot} succeeded (${rowCount} ${rowCount === 1 ? "row" : "rows"}) by sharing READ${r.read_mark_slot} ` +
          `(mark F${r.read_mark_frame}, snap F${r.snapshot_frame}) after ${r.shm_busy_probes} xShmLock probes (+${probesDelta}) ` +
          `— backfill stays capped at F${r.read_mark_frame}`;
        alert = true;
      } else if (r && r.read_mark_slot !== null) {
        banner =
          `R${slot} pinned snap F${r.snapshot_frame ?? r.read_mark_frame ?? "?"} via READ${r.read_mark_slot} ` +
          `(mark F${r.read_mark_frame ?? "?"}) · ${rowCount} ${rowCount === 1 ? "row" : "rows"}`;
      } else {
        banner = `R${slot} transaction opened (${rowCount} ${rowCount === 1 ? "row" : "rows"})`;
      }

      ctx.setState({ ...cur, readerObservedRows: nextRows, banner, bannerAlert: alert, snapshot: after });
      ctx.setScrubIndex(Math.max(0, after.vfs_events.length - 1));
      ctx.renderAll();
    } else if (action === "query") {
      const rc = engine.execSql(slot, "SELECT count(*) FROM ledger;");
      const after = engine.snapshot();
      const rowCount = Number(after.last_query.rows[0]?.[0] ?? 0);
      const nextRows = rc === 0 ? { ...cur.readerObservedRows, [slot]: rowCount } : cur.readerObservedRows;
      const r = after.isolation.readers[slot];
      const snapDesc =
        r?.read_mark_slot === 0
          ? "main.db via READ0"
          : r?.snapshot_frame !== null && r?.snapshot_frame !== undefined
            ? `snap F${r.snapshot_frame}`
            : "latest committed state";
      ctx.setState({
        ...cur,
        readerObservedRows: nextRows,
        banner:
          rc === 0
            ? `R${slot} query observed ${rowCount} ${rowCount === 1 ? "row" : "rows"} (${snapDesc})`
            : `R${slot} query error: ${after.last_error ?? `rc=${rc}`}`,
        bannerAlert: rc !== 0,
        snapshot: after,
      });
      ctx.setScrubIndex(Math.max(0, after.vfs_events.length - 1));
      ctx.renderAll();
    } else if (action === "upgrade") {
      const rc = engine.execSql(
        slot,
        `INSERT INTO ledger VALUES ((SELECT COALESCE(MAX(id), 0) + 1 FROM ledger), 'r${slot}-upgrade', 1);`
      );
      const after = engine.snapshot();
      const ext = after.last_extended_rc;
      const isBusySnap = ext === 517;
      const primaryRc = ext > 0 ? ext & 0xff : rc;
      ctx.setState({
        ...cur,
        banner:
          rc === 0
            ? `R${slot} upgraded read tx to write (snapshot was at WAL tip; COMMIT to publish)`
            : isBusySnap
              ? `R${slot} write upgrade rejected: SQLITE_BUSY_SNAPSHOT (rc=${primaryRc}, ext=517) — stale snapshot preserved`
              : `R${slot} write upgrade failed (rc=${primaryRc}, ext=${ext}): ${after.last_error ?? "error"}`,
        bannerAlert: rc !== 0,
        snapshot: after,
      });
      ctx.setScrubIndex(Math.max(0, after.vfs_events.length - 1));
      ctx.renderAll();
    } else if (action === "release") {
      const rc = engine.execSql(slot, "COMMIT;");
      const after = engine.snapshot();
      const nextRows = { ...cur.readerObservedRows };
      delete nextRows[slot];
      const iso = after.isolation;
      ctx.setState({
        ...cur,
        readerObservedRows: nextRows,
        banner:
          rc === 0
            ? `R${slot} released (COMMIT) · mxSafeFrame=${iso.mx_safe_frame} · starved=${iso.starved_frames}`
            : `R${slot} release error: ${after.last_error ?? `rc=${rc}`}`,
        bannerAlert: rc !== 0,
        snapshot: after,
      });
      ctx.setScrubIndex(Math.max(0, after.vfs_events.length - 1));
      ctx.renderAll();
    }
  });

  document.getElementById("btn-exec-sql")?.addEventListener("click", () => {
    const input = document.getElementById("sql-input") as HTMLTextAreaElement | null;
    const connSel = document.getElementById("sql-conn-select") as HTMLSelectElement | null;
    if (!input || !connSel) return;
    const sql = input.value.trim();
    if (!sql) return;
    const slot = Number(connSel.value) || 0;
    const rc = engine.execSql(slot, sql);
    const snap = engine.snapshot();
    const errText = rc === -3 ? "SQL exceeds 64 KiB cap" : snap.last_error ?? `rc=${rc}`;
    const label = slot === 0 ? "Conn A" : `R${slot}`;
    const extNote = rc !== 0 && snap.last_extended_rc > 0 && snap.last_extended_rc !== rc ? ` (ext=${snap.last_extended_rc})` : "";
    ctx.setState({
      ...ctx.getState(),
      banner: rc === 0
        ? `${label} executed SQL · WAL=${snap.wal_len.toLocaleString()} B`
        : `${label} error${extNote}: ${errText}`,
      bannerAlert: rc !== 0 || snap.wal?.first_invalid_frame !== null,
      snapshot: snap,
    });
    ctx.setScrubIndex(Math.max(0, snap.vfs_events.length - 1));
    ctx.renderAll();
  });

  const scrubber = document.getElementById("vfs-scrubber") as HTMLInputElement | null;
  scrubber?.addEventListener("input", () => ctx.renderScrubOnly(Number(scrubber.value) || 0));

  // Commit 5: Local-only .db / -wal / .walbundle.json export & import (0 network requests, R6).
  const MAX_RAW_FILE_BYTES = 4 * 1024 * 1024;
  const MAX_BUNDLE_JSON_BYTES = 12 * 1024 * 1024;
  let stagedDbBytes: Uint8Array | null = null;
  let stagedWalBytes: Uint8Array | null = null;
  let stagedDbName = "";
  let stagedWalName = "";

  const ioStatusEl = document.getElementById("fixture-io-status");
  const setIoStatus = (msg: string, alert = false) => {
    if (!ioStatusEl) return;
    ioStatusEl.className = "step-detail mono" + (alert ? " alert-detail" : "");
    ioStatusEl.textContent = msg;
  };

  const triggerLocalDownload = (data: BlobPart, mime: string, filename: string) => {
    const blob = new Blob([data], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  document.getElementById("btn-export-db")?.addEventListener("click", () => {
    const bytes = engine.exportArena(ArenaFile.MainDb);
    if (bytes.length === 0) {
      setIoStatus("main.db arena is empty (0 B).", true);
      return;
    }
    triggerLocalDownload(bytes.slice().buffer, "application/vnd.sqlite3", "sqlite-wal-anatomist.db");
    setIoStatus(`Exported sqlite-wal-anatomist.db (${bytes.length.toLocaleString()} B) locally via Blob.`);
  });

  document.getElementById("btn-export-wal")?.addEventListener("click", () => {
    const bytes = engine.exportArena(ArenaFile.Wal);
    if (bytes.length === 0) {
      setIoStatus("-wal arena is empty (0 B).", true);
      return;
    }
    triggerLocalDownload(bytes.slice().buffer, "application/octet-stream", "sqlite-wal-anatomist.db-wal");
    setIoStatus(`Exported sqlite-wal-anatomist.db-wal (${bytes.length.toLocaleString()} B) locally via Blob.`);
  });

  document.getElementById("btn-export-bundle")?.addEventListener("click", () => {
    const dbBytes = engine.exportArena(ArenaFile.MainDb);
    const walBytes = engine.exportArena(ArenaFile.Wal);
    if (dbBytes.length === 0) {
      setIoStatus("Cannot export bundle: main.db is empty.", true);
      return;
    }
    const snap = ctx.getState().snapshot;
    const bundle = {
      schema: "sqlite-wal-anatomist/fixture-v1",
      page_size: snap.db_header?.page_size ?? 4096,
      main_db_b64: encodeBase64Chunked(dbBytes),
      wal_b64: encodeBase64Chunked(walBytes),
    };
    const json = JSON.stringify(bundle);
    triggerLocalDownload(json, "application/json", "sqlite-wal-anatomist.walbundle.json");
    setIoStatus(
      `Exported sqlite-wal-anatomist.walbundle.json (${json.length.toLocaleString()} B JSON · ` +
      `db=${dbBytes.length.toLocaleString()} B, wal=${walBytes.length.toLocaleString()} B).`
    );
  });

  const dbInput = document.getElementById("input-import-db") as HTMLInputElement | null;
  const walInput = document.getElementById("input-import-wal") as HTMLInputElement | null;
  const bundleInput = document.getElementById("input-import-bundle") as HTMLInputElement | null;

  document.getElementById("btn-pick-db")?.addEventListener("click", () => dbInput?.click());
  document.getElementById("btn-pick-wal")?.addEventListener("click", () => walInput?.click());
  document.getElementById("btn-pick-bundle")?.addEventListener("click", () => bundleInput?.click());

  dbInput?.addEventListener("change", async () => {
    const file = dbInput.files?.[0];
    if (!file) return;
    if (file.size > MAX_RAW_FILE_BYTES) {
      setIoStatus(`Rejected ${file.name}: ${file.size.toLocaleString()} B exceeds 4 MiB main.db limit.`, true);
      return;
    }
    stagedDbBytes = new Uint8Array(await file.arrayBuffer());
    stagedDbName = file.name;
    dbInput.value = "";
    setIoStatus(
      `Selected main.db: ${file.name} (${stagedDbBytes.length.toLocaleString()} B)` +
      (stagedWalBytes ? ` + ${stagedWalName} (${stagedWalBytes.length.toLocaleString()} B)` : " · optional -wal not selected") +
      " — click Stage Raw or Import & Recover."
    );
  });

  walInput?.addEventListener("change", async () => {
    const file = walInput.files?.[0];
    if (!file) return;
    if (file.size > MAX_RAW_FILE_BYTES) {
      setIoStatus(`Rejected ${file.name}: ${file.size.toLocaleString()} B exceeds 4 MiB -wal limit.`, true);
      return;
    }
    stagedWalBytes = new Uint8Array(await file.arrayBuffer());
    stagedWalName = file.name;
    walInput.value = "";
    setIoStatus(
      (stagedDbBytes ? `Selected ${stagedDbName} (${stagedDbBytes.length.toLocaleString()} B) + ` : "Selected ") +
      `-wal: ${file.name} (${stagedWalBytes.length.toLocaleString()} B) — click Stage Raw or Import & Recover.`
    );
  });

  bundleInput?.addEventListener("change", async () => {
    const file = bundleInput.files?.[0];
    if (!file) return;
    if (file.size > MAX_BUNDLE_JSON_BYTES) {
      setIoStatus(`Rejected ${file.name}: ${file.size.toLocaleString()} B exceeds 12 MiB bundle limit.`, true);
      return;
    }
    try {
      const parsed = JSON.parse(await file.text()) as {
        schema?: string;
        main_db_b64?: string;
        wal_b64?: string;
      };
      if (parsed.schema !== "sqlite-wal-anatomist/fixture-v1" || typeof parsed.main_db_b64 !== "string") {
        setIoStatus(`Rejected ${file.name}: invalid fixture bundle schema.`, true);
        return;
      }
      const dbRaw = decodeBase64(parsed.main_db_b64);
      const walRaw = parsed.wal_b64 ? decodeBase64(parsed.wal_b64) : new Uint8Array(0);
      if (dbRaw.length > MAX_RAW_FILE_BYTES || walRaw.length > MAX_RAW_FILE_BYTES) {
        setIoStatus(`Rejected ${file.name}: decoded main.db or -wal exceeds 4 MiB arena cap.`, true);
        return;
      }
      stagedDbBytes = dbRaw;
      stagedWalBytes = walRaw;
      stagedDbName = `${file.name}#main.db`;
      stagedWalName = walRaw.length > 0 ? `${file.name}#-wal` : "";
      bundleInput.value = "";
      setIoStatus(
        `Loaded bundle ${file.name}: main.db=${dbRaw.length.toLocaleString()} B, -wal=${walRaw.length.toLocaleString()} B — click Stage Raw or Import & Recover.`
      );
    } catch (err) {
      setIoStatus(`Rejected ${file.name}: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  });

  const executeFixtureImport = (recoverNow: boolean) => {
    if (!stagedDbBytes) {
      setIoStatus("Pick a local main.db (or .walbundle.json) first.", true);
      return;
    }
    const walBytes = stagedWalBytes ?? new Uint8Array(0);
    const rc = engine.importArena(stagedDbBytes, walBytes, recoverNow);
    const nextSnap = engine.snapshot();
    if (rc < 0) {
      const errMsg =
        rc === -1 && stagedDbBytes.length < 100
          ? "main.db must be at least 100 bytes"
          : nextSnap.last_error ?? `rc=${rc}`;
      setIoStatus(`Import rejected (prior arena preserved): ${errMsg}`, true);
      ctx.setState({ ...ctx.getState(), snapshot: nextSnap });
      ctx.renderAll();
      return;
    }

    const diag = nextSnap.import_diagnostics;
    const recoveryFailed = rc === IMPORT_RECOVERY_FAILED || Boolean(diag?.recovery_error);
    const pgSz = diag?.page_size ?? nextSnap.db_header?.page_size ?? 4096;

    hex.undoStack = [];
    hex.stagedWalOffset = null;
    hex.dbWriteUnlocked = false;
    hex.arena = nextSnap.wal_len > 0 ? ArenaFile.Wal : ArenaFile.MainDb;
    const focusIdx = nextSnap.wal?.first_invalid_frame ?? 1;
    const focusFrame = nextSnap.wal?.frames.find((x) => x.index === focusIdx);
    hex.windowStart = focusFrame ? focusFrame.file_offset : 0;
    hex.activeSpanField = focusFrame ? `f${focusFrame.index}.cksum` : nextSnap.wal_len > 0 ? "wal.magic" : null;
    hex.note = recoveryFailed
      ? `Imported ${stagedDbName} (arena replaced; SQLite recovery failed — raw bytes available)`
      : `Imported local fixture ${stagedDbName}`;
    ctx.setLastDiff(null);
    ctx.setComparison(null);

    const warnNote = diag && diag.warnings.length > 0 ? ` · ${diag.warnings.join("; ")}` : "";
    if (recoveryFailed) {
      const recErr =
        diag?.recovery_error ?? nextSnap.last_error ?? "SQLite could not open or recover imported database";
      setIoStatus(
        `Imported ${stagedDbName} (arena replaced), recovery failed: ${recErr} ` +
        `(${pgSz} B pages · db=${nextSnap.main_db_len.toLocaleString()} B · wal=${nextSnap.wal_len.toLocaleString()} B)${warnNote} · ` +
        `Raw bytes loaded for Hex/B-tree inspection (Reset restores scenario).`,
        true
      );
      ctx.setState({
        ...ctx.getState(),
        banner: `Imported fixture replaced arena, but SQLite recovery failed: ${recErr}`,
        bannerAlert: true,
        recoveredRows: null,
        readerObservedRows: {},
        snapshot: nextSnap,
      });
      ctx.setSelectedFrame(focusFrame ? focusFrame.index : 1);
      ctx.setScrubIndex(Math.max(0, nextSnap.vfs_events.length - 1));
      ctx.renderAll();
      return;
    }

    const qcNote =
      diag?.quick_check_ok === true
        ? "quick_check=ok"
        : diag?.quick_check_ok === false
          ? `quick_check=FAIL (${diag.quick_check_message ?? "error"})`
          : "pre-recovery raw";
    const statusText =
      `Imported ${stagedDbName} (${pgSz} B pages · db=${nextSnap.main_db_len.toLocaleString()} B · ` +
      `wal=${nextSnap.wal_len.toLocaleString()} B · ${qcNote})${warnNote}`;
    setIoStatus(statusText, Boolean(diag && (diag.quick_check_ok === false || (!recoverNow && nextSnap.wal?.first_invalid_frame))));
    ctx.setState({
      ...ctx.getState(),
      banner: recoverNow
        ? `Imported & recovered local fixture (${pgSz} B page · ${qcNote})`
        : `Staged raw local fixture (${nextSnap.wal?.frames.length ?? 0} WAL frames · -shm unmapped) · Click Simulate Power Cut to run walIndexRecover()`,
      bannerAlert: !recoverNow || Boolean(nextSnap.wal?.first_invalid_frame) || diag?.quick_check_ok === false,
      recoveredRows: null,
      readerObservedRows: {},
      snapshot: nextSnap,
    });
    ctx.setSelectedFrame(focusFrame ? focusFrame.index : 1);
    ctx.setScrubIndex(Math.max(0, nextSnap.vfs_events.length - 1));
    ctx.renderAll();
  };

  document.getElementById("btn-import-stage")?.addEventListener("click", () => executeFixtureImport(false));
  document.getElementById("btn-import-recover")?.addEventListener("click", () => executeFixtureImport(true));
}
