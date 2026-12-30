import { EngineSnapshot, FrameStatus, WalFrame } from "./types";

const HERO_MAX_VISIBLE_FRAMES = 24;

function hex32(v: number): string {
  return "0x" + (v >>> 0).toString(16).padStart(8, "0");
}

function connName(slot: number): string {
  return slot === 0 ? "Conn A" : `R${slot}`;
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
  let winStart = 0;
  let winEnd = 0;
  let visibleFrames: WalFrame[] = [];

  if (wal) {
    const total = wal.frames.length;
    if (total <= HERO_MAX_VISIBLE_FRAMES) {
      winStart = 0;
      winEnd = total;
    } else {
      const anchor = Math.max(1, Math.min(total, cb.selectedFrame ?? wal.first_invalid_frame ?? 1)) - 1;
      const half = Math.floor(HERO_MAX_VISIBLE_FRAMES / 2);
      winStart = Math.max(0, Math.min(total - HERO_MAX_VISIBLE_FRAMES, anchor - half));
      winEnd = Math.min(total, winStart + HERO_MAX_VISIBLE_FRAMES);
    }
    visibleFrames = wal.frames.slice(winStart, winEnd);

    const endian = wal.header.big_endian_checksum ? "BE" : "LE";
    const tail = wal.trailing_bytes > 0 ? ` + ${wal.trailing_bytes} B partial` : "";
    const winNote =
      total > HERO_MAX_VISIBLE_FRAMES
        ? ` · Showing F${winStart + 1}..F${winEnd} of ${total} frames`
        : "";
    metaEl.textContent =
      `WAL STREAM · 32 B HDR + ${total} FRAMES (${snap.wal_len.toLocaleString()} B${tail}) · ${endian} (${hex32(wal.header.magic)})${winNote}`;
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

    for (const f of visibleFrames) {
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

  const iso = snap.isolation;
  pinMetaEl.replaceChildren();
  pinMetaEl.append(el("span", "pin-label-main", "SHM aReadMark[0..4]"));
  const sub = el("span", "pin-label-sub", `mxFrame=${iso.mx_frame} · nBackfill=${iso.n_backfill} · mxSafe=${iso.mx_safe_frame}`);
  if (iso.starved_frames > 0) {
    sub.append(" · ", el("span", "text-verm", `starved=${iso.starved_frames}`));
  }
  pinMetaEl.append(sub);

  pinTrackEl.replaceChildren();
  const read0 = iso.read_mark_slots[0];
  if (!wal || visibleFrames.length === 0) {
    const r0Note =
      read0 && read0.holder_conns.length > 0
        ? ` · ${read0.holder_conns.map(connName).join(", ")} reading main.db via READ0`
        : " · no active reader pin";
    const emptySlot = el("div", "pin-slot backfilled", `0 WAL frames · main.db up to date${r0Note}`);
    emptySlot.title = emptySlot.textContent ?? "";
    pinTrackEl.append(emptySlot);
    return;
  }

  const dynamicSlots = iso.read_mark_slots.slice(1);
  for (const f of visibleFrames) {
    const i = f.index;
    const pinnedAtI = dynamicSlots.filter((rm) => rm.mark_frame === i && rm.holder_conns.length > 0);
    const hasRead0AtF1 = i === 1 && read0 && read0.holder_conns.length > 0;
    const isBackfilled = i <= iso.n_backfill;

    let cls = "pin-slot";
    let label = `F${i} · Eligible`;
    let detail = label;

    if (pinnedAtI.length > 0) {
      cls += " pinned";
      const parts = pinnedAtI.map(
        (rm) => `${rm.holder_conns.map(connName).join(", ")} @ ${rm.lock_name}`
      );
      label = `F${i} · ${parts.join("; ")}`;
      detail = `${label} (blocks TRUNCATE${pinnedAtI.some((rm) => rm.blocks_backfill) ? " & backfill" : ""})`;
    } else if (hasRead0AtF1) {
      const holders = read0.holder_conns.map(connName).join(", ");
      if (read0.blocks_truncate_indirect) {
        cls += " pinned";
        label = `F1 · ${holders} @ READ0 (main.db · indirect)`;
        detail = `${holders} reading main.db via READ0; blocks backfill and indirectly blocks TRUNCATE`;
      } else {
        cls += " backfilled";
        label = `F1 · ${holders} @ READ0 (main.db)`;
        detail = `${holders} reading main.db via READ0 at backfill parity (allows TRUNCATE)`;
      }
    } else if (isBackfilled) {
      cls += " backfilled";
      label = `F${i} · Backfilled`;
      detail = `Frame ${i} covered by nBackfill (${iso.n_backfill})`;
    } else if (f.status !== "Valid") {
      cls += " broken";
      label = `F${i} · ${f.status === "AfterBreak" ? "Unreplayed tail" : "Recovery halt"}`;
      detail = `Frame ${i}: ${f.status}`;
    } else if (iso.starved_frames > 0 && i > iso.mx_safe_frame) {
      label = `F${i} · Starved (> mxSafe F${iso.mx_safe_frame})`;
      detail = `Frame ${i} cannot be backfilled while mxSafeFrame=${iso.mx_safe_frame}`;
    }

    const slotNode = el("div", cls, label);
    slotNode.title = detail;
    slotNode.setAttribute("aria-label", detail);
    pinTrackEl.append(slotNode);
  }
}
