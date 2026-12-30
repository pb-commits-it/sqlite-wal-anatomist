import { HexLoupeState } from "./render_hex";
import { CheckpointDiffEntry } from "./render_shm";
import { executePowerCutRecovery, ScenarioRunState } from "./scenarios";
import { ArenaFile, CheckpointMode, FaultKind, ScenarioId } from "./types";
import { WalEngine } from "./wasm_bridge";

export interface ControllerCtx {
  engine: WalEngine;
  hex: HexLoupeState;
  getState: () => ScenarioRunState;
  setState: (s: ScenarioRunState) => void;
  setSelectedFrame: (idx: number) => void;
  focusWalFrame: (idx: number) => void;
  setScrubIndex: (idx: number) => void;
  setLastDiff: (d: CheckpointDiffEntry | null) => void;
  resetToScenario: (id: ScenarioId) => void;
  renderAll: () => void;
  renderScrubOnly: (idx: number) => void;
}

export function bindControls(ctx: ControllerCtx): void {
  const { engine, hex } = ctx;

  const runCheckpointDiff = (mode: CheckpointMode, modeLabel: string) => {
    const before = ctx.getState().snapshot;
    const rc = engine.checkpoint(mode);
    const after = engine.snapshot();
    const busy = rc === 5 || Boolean(after.last_checkpoint?.busy);
    const marks = after.shm
      ? "[" + after.shm.ckpt_info.read_marks.map((m) => (m === 0xffffffff ? "UNUSED" : String(m))).join(", ") + "]"
      : "unmapped";
    const diff: CheckpointDiffEntry = {
      modeLabel,
      rc,
      busy,
      walBefore: before.wal_len,
      walAfter: after.wal_len,
      nBackfillBefore: before.shm?.ckpt_info.n_backfill ?? 0,
      nBackfillAfter: after.shm?.ckpt_info.n_backfill ?? 0,
      logFrames: after.last_checkpoint?.log_frames ?? 0,
      ckptFrames: after.last_checkpoint?.checkpointed_frames ?? 0,
      pinnedMarks: marks,
    };
    ctx.setLastDiff(diff);
    ctx.setState({
      ...ctx.getState(),
      banner: busy
        ? `${modeLabel} blocked (SQLITE_BUSY) · nBackfill=${diff.nBackfillAfter} · WAL stays ${after.wal_len.toLocaleString()} B`
        : `${modeLabel} SQLITE_OK · backfilled ${diff.ckptFrames}/${diff.logFrames} · WAL=${after.wal_len.toLocaleString()} B`,
      bannerAlert: busy,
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
  document.getElementById("btn-ckpt-truncate")?.addEventListener("click", () => runCheckpointDiff(CheckpointMode.Truncate, "TRUNCATE"));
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
}
