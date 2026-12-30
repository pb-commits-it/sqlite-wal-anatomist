import { ArenaFile, ByteEditRecord, ByteSpan, EngineSnapshot, FrameChecksumDiff } from "./types";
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

function hex32(v: number): string {
  return "0x" + (v >>> 0).toString(16).padStart(8, "0");
}

function hex8(v: number): string {
  return (v & 0xff).toString(16).padStart(2, "0");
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

function buildByteDiffTable(
  title: string,
  baseOff: number,
  rowAName: string,
  rowA: number[],
  rowBName: string,
  rowB: number[],
  xorBytes: number[]
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "diff-subcard";
  const h = document.createElement("h3");
  h.className = "sub-head";
  h.textContent = title;
  wrap.append(h);

  const scroll = document.createElement("div");
  scroll.className = "table-scroll";
  scroll.setAttribute("role", "region");
  scroll.tabIndex = 0;
  scroll.setAttribute("aria-label", title);

  const tbl = document.createElement("table");
  tbl.className = "data-table diff-byte-table";
  const thead = document.createElement("thead");
  const htr = document.createElement("tr");
  const thRow = document.createElement("th");
  thRow.textContent = "Row";
  htr.append(thRow);
  for (let i = 0; i < 8; i++) {
    const th = document.createElement("th");
    th.textContent = `+${baseOff + i}`;
    htr.append(th);
  }
  thead.append(htr);

  const tbody = document.createElement("tbody");
  const rows: [string, number[], boolean][] = [
    [rowAName, rowA, false],
    [rowBName, rowB, false],
    ["XOR", xorBytes, true],
  ];
  for (const [label, arr, isXor] of rows) {
    const tr = document.createElement("tr");
    const tdLbl = document.createElement("td");
    tdLbl.className = "mono";
    tdLbl.textContent = label;
    tr.append(tdLbl);
    for (let i = 0; i < 8; i++) {
      const val = arr[i] ?? 0;
      const td = document.createElement("td");
      const hit = (xorBytes[i] ?? 0) !== 0;
      td.className = "mono" + (hit ? (isXor ? " diff-xor-hit" : " diff-byte-hit") : "");
      td.textContent = hex8(val);
      tr.append(td);
    }
    tbody.append(tr);
  }
  tbl.append(thead, tbody);
  scroll.append(tbl);
  wrap.append(scroll);
  return wrap;
}

function renderChecksumDiffCard(
  diff: FrameChecksumDiff | null,
  snap: EngineSnapshot,
  hex: HexLoupeState,
  onJump: () => void
): void {
  const card = document.getElementById("checksum-diff-card");
  if (!card) return;
  card.replaceChildren();

  const head = document.createElement("div");
  head.className = "panel-head";
  const title = document.createElement("h2");
  title.textContent = diff
    ? `Frame ${diff.frame_index} Checksum & Salt Diff`
    : "Byte-Level Checksum & Salt Diff";
  const badge = document.createElement("span");
  const isErr = diff !== null && diff.status !== "Valid";
  badge.className = "mono small-muted" + (isErr ? " text-verm" : "");
  badge.textContent = diff
    ? `${diff.status} · Δ ${diff.differing_bits} checksum ${diff.differing_bits === 1 ? "bit" : "bits"}`
    : "Select a WAL frame to inspect";
  head.append(title, badge);
  card.append(head);

  if (!diff) {
    const empty = document.createElement("p");
    empty.className = "mono small-muted";
    empty.textContent = "No WAL frames available for checksum diff inspection.";
    card.append(empty);
    return;
  }

  const verdict = document.createElement("div");
  verdict.id = "diff-verdict";
  verdict.className = "step-detail mono" + (isErr ? " alert-detail" : "");
  verdict.textContent =
    diff.halt_reason ??
    "VALID: Check #1 (salt match) -> Check #2 (page_no != 0) -> Check #3 (rolling s0, s1) passed.";
  card.append(verdict);

  // 1. Rolling pipeline strip
  const pipe = document.createElement("div");
  pipe.className = "diff-pipeline";
  const stages: [string, string, boolean][] = [
    ["Seed (s0, s1)", `${hex32(diff.seed_checksum[0])} / ${hex32(diff.seed_checksum[1])}`, false],
    ["Hdr [0..8) Mid", `${hex32(diff.header_mid_checksum[0])} / ${hex32(diff.header_mid_checksum[1])}`, false],
    ["Expected (s0, s1)", `${hex32(diff.expected_bytes[0] << 24 | diff.expected_bytes[1] << 16 | diff.expected_bytes[2] << 8 | diff.expected_bytes[3])} / ${hex32(diff.expected_bytes[4] << 24 | diff.expected_bytes[5] << 16 | diff.expected_bytes[6] << 8 | diff.expected_bytes[7])}`, false],
    ["Stored (s0, s1)", `${hex32(diff.stored_bytes[0] << 24 | diff.stored_bytes[1] << 16 | diff.stored_bytes[2] << 8 | diff.stored_bytes[3])} / ${hex32(diff.stored_bytes[4] << 24 | diff.stored_bytes[5] << 16 | diff.stored_bytes[6] << 8 | diff.stored_bytes[7])}`, diff.differing_bits > 0],
    ["Hamming XOR Δ", `${diff.differing_bits} bits (s0^=${hex32(diff.s0_xor)}, s1^=${hex32(diff.s1_xor)})`, diff.differing_bits > 0],
  ];
  for (const [k, v, alert] of stages) {
    const item = document.createElement("div");
    item.className = "diff-stage" + (alert ? " alert" : "");
    const ke = document.createElement("span");
    ke.className = "spec-k";
    ke.textContent = k;
    const ve = document.createElement("span");
    ve.className = "mono" + (alert ? " text-verm" : "");
    ve.textContent = v;
    item.append(ke, ve);
    pipe.append(item);
  }
  card.append(pipe);

  // 2 & 3. 8-byte Checksum Diff Grid (+16..+24) & 8-byte Salt Diff Grid (+8..+16)
  const grids = document.createElement("div");
  grids.className = "diff-grids";
  grids.append(
    buildByteDiffTable(
      "Checksum Byte Diff (+16..+24)",
      16,
      "Stored",
      diff.stored_bytes,
      "Expected",
      diff.expected_bytes,
      diff.checksum_byte_xor
    ),
    buildByteDiffTable(
      "Salt Byte Diff (+8..+16 · outside checksum)",
      8,
      "WAL Hdr",
      diff.header_salt_bytes,
      "Frame",
      diff.frame_salt_bytes,
      diff.salt_byte_xor
    )
  );
  card.append(grids);

  // 4. 512 B Sector Divergence Strip
  const secHead = document.createElement("h3");
  secHead.className = "sub-head";
  secHead.textContent = `512 B Payload Sector Checkpoints (${diff.sector_checkpoints.length} sectors)`;
  card.append(secHead);

  const secStrip = document.createElement("div");
  secStrip.className = "sector-strip";
  const maxSectors = Math.min(diff.sector_checkpoints.length, 16);
  for (let i = 0; i < maxSectors; i++) {
    const sec = diff.sector_checkpoints[i];
    const changed = sec.matches_baseline === false;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sector-chip mono" + (changed ? " changed" : "");
    btn.dataset.sectorIndex = String(sec.sector_index);
    btn.textContent = changed
      ? `S${sec.sector_index} · TORN (s0 ${hex32(sec.running_s0)})`
      : `S${sec.sector_index} · s0 ${hex32(sec.running_s0)}`;
    btn.title = `Sector ${sec.sector_index} [+0x${sec.byte_start.toString(16)}..+0x${sec.byte_end.toString(16)}) · running (s0=${hex32(sec.running_s0)}, s1=${hex32(sec.running_s1)})`;
    btn.addEventListener("click", () => {
      hex.arena = ArenaFile.Wal;
      hex.windowStart = Math.floor(sec.byte_start / 8) * 8;
      hex.activeSpanField = `f${diff.frame_index}.payload`;
      hex.note = `Jumped to Frame ${diff.frame_index} Sector S${sec.sector_index} (+0x${sec.byte_start.toString(16)})`;
      onJump();
    });
    secStrip.append(btn);
  }
  card.append(secStrip);

  // 5. Mutated Byte Runs (from lazy WAL_BASELINE diff)
  const wdiff = snap.wal_diff;
  if (wdiff && wdiff.runs.length > 0) {
    const runHead = document.createElement("h3");
    runHead.className = "sub-head";
    runHead.textContent = `Mutated WAL Byte Runs (${wdiff.changed_bytes.toLocaleString()} B changed across ${wdiff.runs.length}${wdiff.runs_truncated ? "+" : ""} runs)`;
    card.append(runHead);

    const runList = document.createElement("div");
    runList.className = "diff-runs";
    for (const run of wdiff.runs.slice(0, 8)) {
      const row = document.createElement("div");
      row.className = "diff-run-row";
      const desc = document.createElement("span");
      desc.className = "mono small-muted";
      const beforeHex = run.sample_before.slice(0, 4).map(hex8).join(" ");
      const afterHex = run.sample_after.slice(0, 4).map(hex8).join(" ");
      desc.textContent =
        `+0x${run.start.toString(16)}..+0x${run.end.toString(16)} (${run.len.toLocaleString()} B)` +
        (beforeHex || afterHex ? ` · ${beforeHex || "∅"} -> ${afterHex || "∅"}` : "");
      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "btn btn-sm";
      jumpBtn.dataset.jumpHexOffset = String(run.start);
      jumpBtn.textContent = "Jump to Hex";
      jumpBtn.addEventListener("click", () => {
        const walLen = snap.wal_len;
        hex.arena = ArenaFile.Wal;
        hex.windowStart = walLen > 0 ? Math.floor(Math.min(run.start, Math.max(0, walLen - 1)) / 8) * 8 : 0;
        hex.activeSpanField = null;
        hex.note = `Jumped to mutated run +0x${run.start.toString(16)}..+0x${run.end.toString(16)} (${run.len} B)`;
        onJump();
      });
      row.append(desc, jumpBtn);
      runList.append(row);
    }
    card.append(runList);
  }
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

  const frames = snap.wal?.frames ?? [];
  const activeFrame =
    hex.arena === ArenaFile.Wal
      ? frameIndexForWalOffset(snap, hex.windowStart) ?? selectedFrame
      : selectedFrame;
  const resolvedFrame =
    activeFrame !== null && frames.some((f) => f.index === activeFrame)
      ? activeFrame
      : frames[0]?.index ?? null;

  if (frameSel) {
    frameSel.replaceChildren();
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
      frameSel.value = String(resolvedFrame ?? frames[0].index);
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
        btn.textContent = hex8(val);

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
            hex.note = `Flipped bit 0 at +0x${off.toString(16)}: 0x${hex8(val)} -> 0x${hex8(next)}`;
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

  const diff = resolvedFrame !== null ? engine.frameDiff(resolvedFrame) : null;
  renderChecksumDiffCard(diff, snap, hex, onFocusSpan);
}
