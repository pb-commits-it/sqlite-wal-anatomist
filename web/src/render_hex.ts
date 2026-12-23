import { ArenaFile, ByteEditRecord, ByteSpan, EngineSnapshot } from "./types";
import { WalEngine } from "./wasm_bridge";

const WINDOW_BYTES = 128;

export interface HexLoupeState {
  arena: ArenaFile;
  windowStart: number;
  activeSpanField: string | null;
  stagedWalOffset: number | null;
  dbWriteUnlocked: boolean;
  undoStack: ByteEditRecord[];
  note: string;
}

function collectSpans(snap: EngineSnapshot, arena: ArenaFile): ByteSpan[] {
  if (arena === ArenaFile.Wal) {
    const wal = snap.wal;
    if (!wal) return [];
    const out: ByteSpan[] = [...wal.header.spans];
    for (const f of wal.frames) out.push(...f.spans);
    return out;
  }
  if (arena === ArenaFile.Shm) return snap.shm ? [...snap.shm.spans] : [];
  const out: ByteSpan[] = [];
  if (snap.db_header) out.push(...snap.db_header.spans);
  for (const pg of snap.btree_pages) {
    const base = (pg.page_no - 1) * pg.page_size;
    for (const s of pg.spans) {
      out.push({ start: base + s.start, end: base + s.end, field: `p${pg.page_no}.${s.field}`, label: `Pg ${pg.page_no}: ${s.label}` });
    }
  }
  return out;
}

function findSpanAt(spans: ByteSpan[], offset: number): ByteSpan | null {
  let best: ByteSpan | null = null;
  for (const s of spans) {
    if (offset >= s.start && offset < s.end && (!best || s.end - s.start < best.end - best.start)) {
      best = s;
    }
  }
  return best;
}

export function frameIndexForWalOffset(snap: EngineSnapshot, offset: number): number | null {
  const wal = snap.wal;
  if (!wal || wal.frames.length === 0) return null;
  const frameSize = wal.header.page_size + 24;
  for (let i = 0; i < wal.frames.length; i++) {
    const f = wal.frames[i];
    const nextOff = i + 1 < wal.frames.length ? wal.frames[i + 1].file_offset : f.file_offset + frameSize;
    if (offset < nextOff) return f.index;
  }
  return wal.frames[wal.frames.length - 1].index;
}

export function renderHexLoupe(
  engine: WalEngine,
  snap: EngineSnapshot,
  hex: HexLoupeState,
  selectedFrame: number | null,
  onMutate: () => void,
  onFocusSpan: () => void
): void {
  const grid = document.getElementById("hex-grid");
  const spanList = document.getElementById("hex-span-list");
  const readout = document.getElementById("hex-hover-readout");
  const winLabel = document.getElementById("hex-window-label");
  const undoBtn = document.getElementById("btn-hex-undo") as HTMLButtonElement | null;
  const unlockBtn = document.getElementById("btn-unlock-db") as HTMLButtonElement | null;
  const frameSel = document.getElementById("flip-frame-select") as HTMLSelectElement | null;
  if (!grid || !spanList || !readout || !winLabel) return;

  for (const [id, file] of [
    ["hex-arena-wal", ArenaFile.Wal],
    ["hex-arena-main", ArenaFile.MainDb],
    ["hex-arena-shm", ArenaFile.Shm],
  ] as [string, ArenaFile][]) {
    document.getElementById(id)?.setAttribute("aria-pressed", String(hex.arena === file));
  }

  if (unlockBtn) {
    unlockBtn.setAttribute("aria-pressed", String(hex.dbWriteUnlocked));
    unlockBtn.textContent = hex.dbWriteUnlocked ? "Main DB writes: UNLOCKED" : "Unlock Main DB writes";
  }
  if (undoBtn) {
    undoBtn.disabled = hex.undoStack.length === 0;
    undoBtn.textContent = hex.undoStack.length > 0 ? `Undo (${hex.undoStack.length})` : "Undo";
  }

  const totalLen = engine.arenaLen(hex.arena);
  if (hex.windowStart >= totalLen) hex.windowStart = 0;
  hex.windowStart = Math.floor(Math.max(0, hex.windowStart) / 8) * 8;

  if (frameSel) {
    frameSel.replaceChildren();
    const frames = snap.wal?.frames ?? [];
    if (frames.length === 0) {
      const opt = document.createElement("option");
      opt.value = "0";
      opt.textContent = "No WAL frames";
      frameSel.append(opt);
    } else {
      for (const f of frames) {
        const opt = document.createElement("option");
        opt.value = String(f.index);
        opt.textContent = `Frame ${f.index} (pg ${f.page_no})`;
        frameSel.append(opt);
      }
      const activeFrame =
        hex.arena === ArenaFile.Wal
          ? frameIndexForWalOffset(snap, hex.windowStart) ?? selectedFrame
          : selectedFrame;
      if (activeFrame !== null && frames.some((f) => f.index === activeFrame)) {
        frameSel.value = String(activeFrame);
      } else {
        frameSel.value = String(frames[0].index);
      }
    }
  }

  const bytes = engine.readArenaSlice(hex.arena, hex.windowStart, WINDOW_BYTES);
  const spans = collectSpans(snap, hex.arena);
  const activeSpan = spans.find((s) => s.field === hex.activeSpanField) ?? null;

  const endOff = Math.min(totalLen, hex.windowStart + bytes.length);
  winLabel.textContent =
    totalLen === 0
      ? "Arena empty (0 B)"
      : `0x${hex.windowStart.toString(16).padStart(4, "0")}..0x${endOff.toString(16).padStart(4, "0")} of ${totalLen.toLocaleString()} B`;

  readout.textContent =
    hex.note ||
    (hex.arena === ArenaFile.MainDb && !hex.dbWriteUnlocked
      ? "Main DB is read-only. Toggle \"Unlock Main DB writes\" to edit bytes, or switch to -wal."
      : "Click any byte to XOR bit 0 immediately (live checksum recompute). Hover to inspect its decoded field.");

  const mutatedSet = new Set(hex.undoStack.filter((u) => u.file === hex.arena).map((u) => u.offset));
  if (hex.arena === ArenaFile.Wal && hex.stagedWalOffset !== null) {
    mutatedSet.add(hex.stagedWalOffset);
  }
  grid.replaceChildren();
  if (bytes.length === 0) {
    const empty = document.createElement("div");
    empty.className = "mono small-muted";
    empty.textContent = "0 bytes in selected arena.";
    grid.append(empty);
  } else {
    for (let r = 0; r < bytes.length; r += 8) {
      const row = document.createElement("div");
      row.className = "hex-row";
      const addr = document.createElement("span");
      addr.className = "hex-addr mono";
      addr.textContent = "0x" + (hex.windowStart + r).toString(16).padStart(4, "0");
      row.append(addr);

      let ascii = "";
      for (let c = 0; c < 8; c++) {
        const idx = r + c;
        if (idx >= bytes.length) {
          row.append(document.createElement("span"));
          ascii += " ";
          continue;
        }
        const off = hex.windowStart + idx;
        const val = bytes[idx];
        ascii += val >= 32 && val <= 126 ? String.fromCharCode(val) : ".";

        const sp = findSpanAt(spans, off);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "hex-byte mono";
        btn.dataset.hexOffset = String(off);
        btn.textContent = val.toString(16).padStart(2, "0");

        if (activeSpan && off >= activeSpan.start && off < activeSpan.end) btn.classList.add("span-active");
        else if (sp) btn.classList.add("span-cy");
        if (mutatedSet.has(off)) btn.classList.add("span-verm");

        const describe = () => {
          const ch = val >= 32 && val <= 126 ? `'${String.fromCharCode(val)}'` : ".";
          readout.textContent =
            `+0x${off.toString(16).padStart(4, "0")} = 0x${btn.textContent} (${val}, ${ch})` +
            (sp ? ` · ${sp.field}: ${sp.label}` : " · unmapped interior");
        };
        btn.addEventListener("mouseenter", describe);
        btn.addEventListener("focus", describe);
        btn.addEventListener("click", () => {
          if (hex.arena === ArenaFile.MainDb && !hex.dbWriteUnlocked) {
            hex.note = `Main DB byte +0x${off.toString(16)} is read-only. Click "Unlock Main DB writes" to mutate.`;
            readout.textContent = hex.note;
            return;
          }
          const next = val ^ 0x01;
          if (engine.corruptByte(hex.arena, off, next) === 0) {
            hex.undoStack.push({ file: hex.arena, offset: off, prevVal: val, nextVal: next });
            hex.note = `Flipped bit 0 at +0x${off.toString(16)}: 0x${val.toString(16).padStart(2, "0")} -> 0x${next.toString(16).padStart(2, "0")}`;
            onMutate();
          }
        });
        row.append(btn);
      }
      const asc = document.createElement("span");
      asc.className = "hex-ascii mono";
      asc.textContent = ascii;
      row.append(asc);
      grid.append(row);
    }
  }

  spanList.replaceChildren();
  for (const s of spans.slice(0, 48)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "span-btn mono" + (hex.activeSpanField === s.field ? " active" : "");
    b.dataset.spanField = s.field;
    b.textContent = `${s.field} [0x${s.start.toString(16)}..0x${s.end.toString(16)}) · ${s.label}`;
    b.addEventListener("click", () => {
      hex.activeSpanField = s.field;
      hex.windowStart = Math.floor(s.start / 8) * 8;
      hex.note = `Focused ${s.field} (${s.end - s.start} B): ${s.label}`;
      onFocusSpan();
    });
    spanList.append(b);
  }
}
