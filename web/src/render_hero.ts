import { EngineSnapshot, FrameStatus, WalFrame } from "./types";

const READMARK_UNUSED = 0xffffffff;

function hex32(v: number): string {
  return "0x" + (v >>> 0).toString(16).padStart(8, "0");
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function statusBadge(status: FrameStatus, isCommit: boolean): string {
  if (status === "ChecksumMismatch") return "CHECKSUM BREAK";
  if (status === "SaltMismatch") return "SALT MISMATCH";
  if (status === "ZeroPage") return "ZERO PAGE";
  if (status === "AfterBreak") return "AFTER BREAK";
  return isCommit ? "COMMIT · VALID" : "VALID CHAIN";
}

function frameClass(f: WalFrame, selectedFrame: number | null): string {
  const parts = ["wal-cell"];
  if (f.status === "ChecksumMismatch" || f.status === "SaltMismatch" || f.status === "ZeroPage") {
    parts.push("corrupt");
  } else if (f.status === "AfterBreak") {
    parts.push("unreplayed");
  } else if (f.is_commit) {
    parts.push("commit");
  }
  if (selectedFrame === f.index) {
    parts.push("selected");
  }
  return parts.join(" ");
}

export interface HeroRenderCallbacks {
  selectedFrame: number | null;
  onSelectFrame: (frameIndex: number) => void;
}

export function renderHeroWalStrip(
  snap: EngineSnapshot,
  banner: string,
  bannerAlert: boolean,
  cb: HeroRenderCallbacks
): void {
  const metaEl = document.getElementById("plate-meta-info");
  const pillEl = document.getElementById("recovery-pill");
  const stripEl = document.getElementById("wal-strip");
  const pinMetaEl = document.getElementById("pin-meta");
  const pinTrackEl = document.getElementById("pin-track");
  if (!metaEl || !pillEl || !stripEl || !pinMetaEl || !pinTrackEl) return;

  const wal = snap.wal;
  if (wal) {
    const endian = wal.header.big_endian_checksum ? "BE" : "LE";
    const tail = wal.trailing_bytes > 0 ? ` + ${wal.trailing_bytes} B partial` : "";
    metaEl.textContent =
      `WAL STREAM · 32 B HDR + ${wal.frames.length} FRAMES (${snap.wal_len.toLocaleString()} B${tail}) · ${endian} (${hex32(wal.header.magic)})`;
  } else {
    metaEl.textContent = `WAL STREAM · ${snap.wal_len.toLocaleString()} B (EMPTY / TRUNCATED)`;
  }

  pillEl.className = bannerAlert ? "status-pill alert" : "status-pill ok";
  pillEl.textContent = banner;

  stripEl.replaceChildren();
  if (!wal) {
    const empty = el("div", "wal-cell hdr empty-wal");
    empty.append(
      el("div", "cell-top", "WAL TRUNCATED (0 B)"),
      el("div", "cell-kv", "All committed frames backfilled into main.db and -wal truncated to 0 B."),
      el("div", "cell-flag", "CLEAN CHECKPOINT")
    );
    stripEl.append(empty);
  } else {
    const hdr = el("div", wal.header.checksum_valid ? "wal-cell hdr" : "wal-cell corrupt");
    const hTop = el("div", "cell-top");
    hTop.append(el("span", "", "WAL HDR"), el("span", "", "0..32"));
    const hKv = el("div", "cell-kv");
    hKv.textContent =
      `magic ${hex32(wal.header.magic)}\nckpt_seq ${wal.header.checkpoint_seq}\nsalt1 ${hex32(wal.header.salt_1)}\ns0 ${hex32(wal.header.stored_checksum[0])}`;
    const hFlag = el("div", "cell-flag", wal.header.checksum_valid ? "HEADER OK" : "HDR CORRUPT");
    hdr.append(hTop, hKv, hFlag);
    stripEl.append(hdr);

    for (const f of wal.frames) {
      const btn = el("button", frameClass(f, cb.selectedFrame));
      btn.type = "button";
      btn.dataset.walFrame = String(f.index);
      btn.dataset.frameStatus = f.status;
      btn.setAttribute("aria-pressed", String(cb.selectedFrame === f.index));
      btn.addEventListener("click", () => cb.onSelectFrame(f.index));

      const top = el("span", "cell-top");
      top.append(
        el("span", "", `F${f.index} · pg ${f.page_no}`),
        el("span", "", `+0x${f.file_offset.toString(16)}`)
      );
      const kv = el("span", "cell-kv");
      kv.textContent =
        `db_size ${f.db_size_on_commit}\ns0 ${hex32(f.stored_checksum[0])}\nexp ${hex32(f.expected_checksum[0])}`;
      const flag = el("span", "cell-flag", statusBadge(f.status, f.is_commit));
      btn.append(top, kv, flag);
      stripEl.append(btn);
    }
  }

  const shm = snap.shm;
  const nBackfill = shm?.ckpt_info.n_backfill ?? 0;
  const mxFrame = shm?.header_0.mx_frame ?? 0;
  const readMarks = shm?.ckpt_info.read_marks ?? [
    0,
    READMARK_UNUSED,
    READMARK_UNUSED,
    READMARK_UNUSED,
    READMARK_UNUSED,
  ];
  const activePin = readMarks.slice(1).find((m) => m !== READMARK_UNUSED) ?? null;

  pinMetaEl.replaceChildren();
  pinMetaEl.append(
    el("span", "pin-label-main", "SHM aReadMark[0..4]"),
    el("span", "pin-label-sub", `mxFrame=${mxFrame} · nBackfill=${nBackfill}`)
  );

  pinTrackEl.replaceChildren();
  if (!wal || wal.frames.length === 0) {
    pinTrackEl.append(
      el("div", "pin-slot backfilled", "0 WAL frames · main.db up to date · no active reader pin")
    );
    return;
  }

  for (let i = 1; i <= wal.frames.length; i++) {
    const f = wal.frames[i - 1];
    const isPinned = activePin !== null && activePin === i && snap.conn_in_tx[1];
    const isPinnedAtZero = activePin === 0 && i === 1 && snap.conn_in_tx[1];
    const isBackfilled = i <= nBackfill;

    let cls = "pin-slot";
    let label = `F${i} · Eligible`;
    if (isPinned || isPinnedAtZero) {
      cls += " pinned";
      label = isPinnedAtZero
        ? `F${i} · Conn B pinned at 0 (blocks TRUNCATE)`
        : `F${i} · Conn B aReadMark=${activePin} (pinned)`;
    } else if (isBackfilled) {
      cls += " backfilled";
      label = `F${i} · Backfilled to main.db`;
    } else if (f && f.status !== "Valid") {
      cls += " broken";
      label = `F${i} · ${f.status === "AfterBreak" ? "Unreplayed tail" : "Recovery halt"}`;
    }
    pinTrackEl.append(el("div", cls, label));
  }
}
