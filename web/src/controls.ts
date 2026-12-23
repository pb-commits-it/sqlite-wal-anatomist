import { HexLoupeState } from "./render_hex";
import { CheckpointDiffEntry } from "./render_shm";
import { executePowerCutRecovery, ScenarioRunState } from "./scenarios";
import { ArenaFile, CheckpointMode, ScenarioId } from "./types";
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
    ctx.setState({ ...ctx.getState(), banner: "Conn B pinned active read snapshot (aReadMark held)", bannerAlert: false, snapshot: engine.snapshot() });
    ctx.renderAll();
  });
  document.getElementById("btn-ckpt-passive")?.addEventListener("click", () => runCheckpointDiff(CheckpointMode.Passive, "PASSIVE"));
  document.getElementById("btn-ckpt-truncate")?.addEventListener("click", () => runCheckpointDiff(CheckpointMode.Truncate, "TRUNCATE"));
  document.getElementById("btn-release-reader")?.addEventListener("click", () => {
    engine.execSql(1, "COMMIT;");
    ctx.setState({ ...ctx.getState(), banner: "Conn B committed · Reader pin released — TRUNCATE can now reset -wal to 0 B", bannerAlert: false, snapshot: engine.snapshot() });
    ctx.renderAll();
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
    ctx.setState({
      ...ctx.getState(),
      banner: rc === 0
        ? `Conn ${slot === 0 ? "A" : "B"} executed SQL · WAL=${snap.wal_len.toLocaleString()} B`
        : `Conn ${slot === 0 ? "A" : "B"} error: ${errText}`,
      bannerAlert: rc !== 0 || snap.wal?.first_invalid_frame !== null,
      snapshot: snap,
    });
    ctx.setScrubIndex(Math.max(0, snap.vfs_events.length - 1));
    ctx.renderAll();
  });

  const scrubber = document.getElementById("vfs-scrubber") as HTMLInputElement | null;
  scrubber?.addEventListener("input", () => ctx.renderScrubOnly(Number(scrubber.value) || 0));
}
