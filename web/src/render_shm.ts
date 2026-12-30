import { CheckpointResult, CkptPresetId, EngineSnapshot } from "./types";

const LOCK_NAMES = ["WRITE", "CKPT", "RECOVER", "READ0", "READ1", "READ2", "READ3", "READ4"];

function connOwnerLabel(slot: number): string {
  return slot === 0 ? "Conn A" : `R${slot}`;
}

export interface CheckpointDiffEntry {
  modeLabel: string;
  connSlot: number;
  slotNote: string;
  rc: number;
  busy: boolean;
  locked: boolean;
  framesAvailable: boolean;
  walBefore: number;
  walAfter: number;
  nBackfillBefore: number;
  nBackfillAfter: number;
  logFrames: number;
  ckptFrames: number;
  mainPagesWritten: number;
  walTruncated: boolean;
  locksAcquired: string[];
  locksBusy: string[];
  pinnedMarks: string;
}

export interface CheckpointMatrixRow {
  modeLabel: string;
  result: CheckpointResult;
  behavior: string;
}

export interface CheckpointComparisonReport {
  preset: CkptPresetId;
  presetTitle: string;
  lesson: string;
  rows: CheckpointMatrixRow[];
}

function addRow(parent: HTMLElement, key: string, val: string, alert = false): void {
  const row = document.createElement("div");
  row.className = "spec-row";
  const k = document.createElement("span");
  k.className = "spec-k";
  k.textContent = key;
  const v = document.createElement("span");
  v.className = "spec-v" + (alert ? " text-verm" : "");
  v.textContent = val;
  row.append(k, v);
  parent.append(row);
}

function formatFrameRatio(available: boolean, ckptFrames: number, logFrames: number): string {
  if (!available || ckptFrames < 0 || logFrames < 0) return "—";
  return `${ckptFrames} / ${logFrames}`;
}

function lockVerdict(snap: EngineSnapshot, lockIdx: number): { text: string; alert: boolean } {
  const sharedMask = snap.shm_locks.shared_holders[lockIdx] ?? 0;
  const excl = snap.shm_locks.excl_holder[lockIdx] ?? -1;
  if (lockIdx < 3) {
    return excl >= 0
      ? { text: "exclusive held", alert: true }
      : sharedMask !== 0
        ? { text: "shared held", alert: false }
        : { text: "clear", alert: false };
  }
  const rm = snap.isolation.read_mark_slots[lockIdx - 3];
  if (!rm) return { text: "clear", alert: false };
  if (rm.slot === 0) {
    if (rm.blocks_truncate_indirect) {
      return { text: "blocks backfill & TRUNCATE indirectly (READ0)", alert: true };
    }
    if (rm.holder_conns.length > 0) {
      return { text: "main.db reader (allows TRUNCATE)", alert: false };
    }
    return { text: "clear", alert: false };
  }
  if (rm.blocks_backfill && rm.blocks_truncate) {
    return { text: "blocks backfill & TRUNCATE", alert: true };
  }
  if (rm.blocks_truncate) {
    return { text: "blocks TRUNCATE", alert: true };
  }
  return { text: "clear", alert: false };
}

export function renderShmInspector(
  snap: EngineSnapshot,
  lastDiff: CheckpointDiffEntry | null,
  readerObservedRows: Record<number, number> = {},
  comparison: CheckpointComparisonReport | null = null
): void {
  const diffCard = document.getElementById("ckpt-diff-card");
  const hdrCard = document.getElementById("shm-hdr-card");
  const lockBody = document.getElementById("shm-locks-body");
  const isoSummaryEl = document.getElementById("isolation-summary");
  const readerGrid = document.getElementById("reader-sim-grid");
  const matrixBody = document.getElementById("ckpt-matrix-body");
  const matrixLesson = document.getElementById("ckpt-matrix-lesson");
  if (!diffCard || !hdrCard || !lockBody) return;

  const iso = snap.isolation;
  if (isoSummaryEl) {
    isoSummaryEl.textContent =
      `mxFrame=${iso.mx_frame} · nBackfill=${iso.n_backfill} · mxSafe=${iso.mx_safe_frame} · ` +
      `starved=${iso.starved_frames} (${iso.starved_frame_bytes.toLocaleString()} B) · ` +
      `unreclaimable=${iso.wal_unreclaimable_bytes.toLocaleString()} B`;
  }

  if (readerGrid) {
    readerGrid.replaceChildren();
    for (const r of iso.readers) {
      if (r.conn_slot < 1) continue;
      const card = document.createElement("div");
      const isSharedHigher =
        r.read_mark_slot !== null &&
        r.read_mark_slot >= 1 &&
        r.snapshot_frame !== null &&
        r.read_mark_frame !== null &&
        r.snapshot_frame !== r.read_mark_frame;
      card.className = "reader-card" + (r.in_tx ? " pinned" : "") + (isSharedHigher ? " shared" : "");
      card.dataset.readerCard = String(r.conn_slot);

      const head = document.createElement("div");
      head.className = "reader-card-head";
      const title = document.createElement("strong");
      title.className = "mono";
      title.textContent = r.conn_slot === 5 ? "R5 / Checkpointer (slot 5)" : `Reader R${r.conn_slot} (slot ${r.conn_slot})`;

      const badge = document.createElement("span");
      badge.className = "reader-badge mono" + (r.in_tx ? " active" : "");
      if (!r.in_tx) {
        badge.textContent = r.is_open ? "idle (open)" : "idle";
      } else if (r.read_mark_slot === 0) {
        const r0Slot = iso.read_mark_slots[0];
        badge.textContent = r0Slot?.blocks_truncate_indirect
          ? "pinned: main.db via READ0 (indirect block)"
          : "pinned: main.db via READ0";
      } else if (r.read_mark_slot !== null) {
        const markLabel = r.read_mark_frame !== null ? `mark F${r.read_mark_frame}` : "mark —";
        const snapLabel = r.snapshot_frame !== null ? `snap F${r.snapshot_frame}` : "snap —";
        badge.textContent = isSharedHigher
          ? `shared READ${r.read_mark_slot}: ${snapLabel} (${markLabel})`
          : `pinned: ${snapLabel} via READ${r.read_mark_slot} (${markLabel})`;
      } else {
        badge.textContent = "in-tx (unpinned)";
      }
      head.append(title, badge);

      const meta = document.createElement("div");
      meta.className = "reader-card-meta mono small-muted";
      const obs = readerObservedRows[r.conn_slot];
      const obsText = obs !== undefined ? `${obs} ${obs === 1 ? "row" : "rows"}` : "— rows";
      const probeSpan = document.createElement("span");
      probeSpan.title = "Normal SQLite xShmLock BUSY slot-probe replies during walTryBeginRead (not query errors)";
      probeSpan.textContent = `View: ${obsText} · xShmLock probes: ${r.shm_busy_probes}`;
      meta.append(probeSpan);

      const actions = document.createElement("div");
      actions.className = "reader-card-actions";
      const specs: [string, string, boolean][] = [
        ["pin", "Pin Snapshot", r.in_tx],
        ["query", "Query View", false],
        ["upgrade", "Try Write (BUSY_SNAPSHOT)", !r.in_tx],
        ["release", "Release (COMMIT)", !r.in_tx],
      ];
      for (const [action, label, disabled] of specs) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-sm";
        btn.dataset.readerAction = action;
        btn.dataset.readerSlot = String(r.conn_slot);
        btn.disabled = disabled;
        btn.textContent = label;
        actions.append(btn);
      }

      card.append(head, meta, actions);
      readerGrid.append(card);
    }
  }

  diffCard.replaceChildren();
  if (!lastDiff) {
    addRow(
      diffCard,
      "Checkpoint Diff",
      "Run PASSIVE, FULL, RESTART, or TRUNCATE (or Compare All 4 Modes below) to inspect nBackfill coverage, main.db writes, and SHM lock contention."
    );
  } else {
    const rcLabel = lastDiff.locked
      ? `SQLITE_LOCKED (6 · slot ${lastDiff.connSlot} has open tx)`
      : lastDiff.busy
        ? `SQLITE_BUSY (5 · contended: ${lastDiff.locksBusy.length > 0 ? lastDiff.locksBusy.join(", ") : "lock"})`
        : `SQLITE_OK (${lastDiff.rc})`;
    addRow(diffCard, "Checkpoint Mode", `${lastDiff.modeLabel} · ${lastDiff.slotNote}`);
    addRow(diffCard, "SQLite Result", rcLabel, lastDiff.busy || lastDiff.locked);
    addRow(
      diffCard,
      "nBackfill Covered / Log",
      formatFrameRatio(lastDiff.framesAvailable, lastDiff.ckptFrames, lastDiff.logFrames)
    );
    addRow(diffCard, "nBackfill (before -> after)", `${lastDiff.nBackfillBefore} -> ${lastDiff.nBackfillAfter}`);
    addRow(diffCard, "Main DB Pages Written", String(lastDiff.mainPagesWritten));
    addRow(
      diffCard,
      "-wal size (before -> after)",
      `${lastDiff.walBefore.toLocaleString()} B -> ${lastDiff.walAfter.toLocaleString()} B`,
      lastDiff.walAfter > 0 && lastDiff.modeLabel === "TRUNCATE"
    );
    addRow(
      diffCard,
      "Contended Lock(s)",
      lastDiff.locksBusy.length > 0 ? lastDiff.locksBusy.join(", ") : "none",
      lastDiff.locksBusy.length > 0
    );
    addRow(diffCard, "Active aReadMark[0..4]", lastDiff.pinnedMarks);
  }

  if (matrixLesson) {
    matrixLesson.textContent = comparison
      ? `${comparison.presetTitle}: ${comparison.lesson}`
      : "Choose a workload preset and click Compare All 4 Modes to run PASSIVE, FULL, RESTART, and TRUNCATE side by side on identical starting states.";
  }
  if (matrixBody) {
    matrixBody.replaceChildren();
    if (!comparison || comparison.rows.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 9;
      td.className = "mono small-muted";
      td.textContent = "No 4-mode comparison run yet. Click \"Compare All 4 Modes\" above.";
      tr.append(td);
      matrixBody.append(tr);
    } else {
      for (const row of comparison.rows) {
        const r = row.result;
        const tr = document.createElement("tr");
        const rcText = r.locked
          ? "SQLITE_LOCKED (6)"
          : r.busy
            ? "SQLITE_BUSY (5)"
            : `SQLITE_OK (${r.rc})`;
        const ratio = formatFrameRatio(r.frames_available, r.checkpointed_frames, r.log_frames);
        const nbDelta = `${r.n_backfill_before} -> ${r.n_backfill_after}`;
        const walDelta = `${r.wal_len_before.toLocaleString()} -> ${r.wal_len_after.toLocaleString()} B`;
        const okLocks = r.locks_acquired.length > 0 ? r.locks_acquired.join(", ") : "—";
        const busyLocks = r.locks_busy.length > 0 ? r.locks_busy.join(", ") : "—";
        const cells: [string, boolean][] = [
          [row.modeLabel, false],
          [rcText, r.busy || r.locked],
          [ratio, false],
          [nbDelta, false],
          [String(r.main_pages_written), false],
          [walDelta, false],
          [okLocks, false],
          [busyLocks, r.locks_busy.length > 0],
          [row.behavior, false],
        ];
        for (const [txt, alert] of cells) {
          const td = document.createElement("td");
          td.className = "mono" + (alert ? " lock-held" : "");
          td.textContent = txt;
          tr.append(td);
        }
        matrixBody.append(tr);
      }
    }
  }

  hdrCard.replaceChildren();
  const shm = snap.shm;
  if (!shm) {
    addRow(hdrCard, "WAL-Index (-shm)", "Not mapped (0 B)");
  } else {
    addRow(hdrCard, "walIndexHdr[0] == [1]", shm.headers_match ? `AGREE (iChange=${shm.header_0.i_change})` : "DIVERGED", !shm.headers_match);
    addRow(hdrCard, "mxFrame / nPage", `${shm.header_0.mx_frame} / ${shm.header_0.n_page}`);
    addRow(
      hdrCard,
      "aReadMark[0..4]",
      "[" + shm.ckpt_info.read_marks.map((m) => (m === 0xffffffff ? "UNUSED" : String(m))).join(", ") + "]"
    );
    addRow(hdrCard, "nBackfill / Attempted", `${shm.ckpt_info.n_backfill} / ${shm.ckpt_info.n_backfill_attempted}`);
    addRow(hdrCard, "Header Checksum valid", shm.header_0.checksum_valid ? "VALID" : "CORRUPT", !shm.header_0.checksum_valid);
  }

  lockBody.replaceChildren();
  for (let i = 0; i < LOCK_NAMES.length; i++) {
    const tr = document.createElement("tr");
    const sharedMask = snap.shm_locks.shared_holders[i] ?? 0;
    const excl = snap.shm_locks.excl_holder[i] ?? -1;
    const sharedConns = snap.shm_locks.shared_conn_slots?.[i] ?? [];
    const exclConn = snap.shm_locks.excl_conn_slot?.[i] ?? null;
    const readMark = i >= 3 && shm ? shm.ckpt_info.read_marks[i - 3] : null;
    const markStr =
      readMark === null ? "—" : readMark === 0xffffffff ? "UNUSED" : i === 3 ? "0 (main.db)" : `frame ${readMark}`;

    const stateStr =
      excl >= 0
        ? `EXCLUSIVE (${exclConn !== null ? connOwnerLabel(exclConn) : `h${excl}`})`
        : sharedMask !== 0
          ? `SHARED (${sharedConns.length > 0 ? sharedConns.map(connOwnerLabel).join(", ") : `mask 0x${sharedMask.toString(16)}`})`
          : "unlocked";

    const verdict = lockVerdict(snap, i);
    const cols: [string, boolean][] = [
      [LOCK_NAMES[i], sharedMask !== 0 || excl >= 0],
      [stateStr, sharedMask !== 0 || excl >= 0],
      [markStr, sharedMask !== 0 || excl >= 0],
      [verdict.text, verdict.alert],
    ];
    for (const [text, highlight] of cols) {
      const td = document.createElement("td");
      td.className = "mono" + (highlight ? " lock-held" : "");
      td.textContent = text;
      tr.append(td);
    }
    lockBody.append(tr);
  }
}
