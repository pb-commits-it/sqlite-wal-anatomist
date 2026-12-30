import { EngineSnapshot } from "./types";

const LOCK_NAMES = ["WRITE", "CKPT", "RECOVER", "READ0", "READ1", "READ2", "READ3", "READ4"];

function connOwnerLabel(slot: number): string {
  return slot === 0 ? "Conn A" : `R${slot}`;
}

export interface CheckpointDiffEntry {
  modeLabel: string;
  rc: number;
  busy: boolean;
  walBefore: number;
  walAfter: number;
  nBackfillBefore: number;
  nBackfillAfter: number;
  logFrames: number;
  ckptFrames: number;
  pinnedMarks: string;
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

export function renderShmInspector(
  snap: EngineSnapshot,
  lastDiff: CheckpointDiffEntry | null
): void {
  const diffCard = document.getElementById("ckpt-diff-card");
  const hdrCard = document.getElementById("shm-hdr-card");
  const lockBody = document.getElementById("shm-locks-body");
  if (!diffCard || !hdrCard || !lockBody) return;

  diffCard.replaceChildren();
  if (!lastDiff) {
    addRow(
      diffCard,
      "Checkpoint Diff",
      "Run PASSIVE or TRUNCATE checkpoint while Conn B holds aReadMark[1] to compare backfill vs SQLITE_BUSY."
    );
  } else {
    const rcLabel = lastDiff.busy ? "SQLITE_BUSY (5 · blocked by reader pin)" : `SQLITE_OK (${lastDiff.rc})`;
    addRow(diffCard, "Checkpoint Mode", lastDiff.modeLabel);
    addRow(diffCard, "SQLite Result", rcLabel, lastDiff.busy);
    addRow(diffCard, "Checkpointed / Log Frames", `${lastDiff.ckptFrames} / ${lastDiff.logFrames}`);
    addRow(diffCard, "nBackfill (before -> after)", `${lastDiff.nBackfillBefore} -> ${lastDiff.nBackfillAfter}`);
    addRow(
      diffCard,
      "-wal size (before -> after)",
      `${lastDiff.walBefore.toLocaleString()} B -> ${lastDiff.walAfter.toLocaleString()} B`,
      lastDiff.walAfter > 0 && lastDiff.modeLabel === "TRUNCATE"
    );
    addRow(diffCard, "Active aReadMark[0..4]", lastDiff.pinnedMarks);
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
      readMark === null ? "—" : readMark === 0xffffffff ? "UNUSED" : `frame ${readMark}`;

    const stateStr =
      excl >= 0
        ? `EXCLUSIVE (${exclConn !== null ? connOwnerLabel(exclConn) : `h${excl}`})`
        : sharedMask !== 0
          ? `SHARED (${sharedConns.length > 0 ? sharedConns.map(connOwnerLabel).join(", ") : `mask 0x${sharedMask.toString(16)}`})`
          : "unlocked";

    for (const text of [LOCK_NAMES[i], stateStr, markStr]) {
      const td = document.createElement("td");
      td.className = "mono" + (sharedMask !== 0 || excl >= 0 ? " lock-held" : "");
      td.textContent = text;
      tr.append(td);
    }
    lockBody.append(tr);
  }
}
