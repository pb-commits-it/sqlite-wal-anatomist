import { EngineSnapshot } from "./types";
import { WasmBundleMeta } from "./wasm_bridge";

function hex32(v: number): string {
  return "0x" + (v >>> 0).toString(16).padStart(8, "0");
}

function addSpecRow(parent: HTMLElement, key: string, val: string): void {
  const row = document.createElement("div");
  row.className = "spec-row";
  const k = document.createElement("span");
  k.className = "spec-k";
  k.textContent = key;
  const v = document.createElement("span");
  v.className = "spec-v";
  v.textContent = val;
  row.append(k, v);
  parent.append(row);
}

export function renderSummaryDrawers(
  snap: EngineSnapshot,
  selectedFrame: number | null,
  meta: WasmBundleMeta
): void {
  // Hex summary card (upgraded to full interactive hex<->struct loupe in Slice 4)
  const hexBox = document.getElementById("hex-summary");
  if (hexBox) {
    hexBox.replaceChildren();
    const wal = snap.wal;
    const f = wal?.frames.find((x) => x.index === selectedFrame) ?? wal?.frames[0] ?? null;
    addSpecRow(hexBox, "Active arena", `main.db ${snap.main_db_len} B · -wal ${snap.wal_len} B · -shm ${snap.shm_len} B`);
    if (f) {
      addSpecRow(hexBox, "Selected frame", `Frame ${f.index} (page ${f.page_no}) @ +0x${f.file_offset.toString(16)}`);
      addSpecRow(hexBox, "Stored vs Expected (s0,s1)", `(${hex32(f.stored_checksum[0])}, ${hex32(f.stored_checksum[1])}) vs (${hex32(f.expected_checksum[0])}, ${hex32(f.expected_checksum[1])})`);
      addSpecRow(hexBox, "Frame status", f.status);
    } else {
      addSpecRow(hexBox, "Selected frame", "No WAL frames present");
    }
  }

  // B-Tree summary card
  const btreeBox = document.getElementById("btree-summary");
  if (btreeBox) {
    btreeBox.replaceChildren();
    const hdr = snap.db_header;
    if (hdr) {
      addSpecRow(btreeBox, "Page 1 DB Header", `SQLite format 3 · ${hdr.page_size} B · write v${hdr.write_version}/read v${hdr.read_version}`);
      addSpecRow(btreeBox, "DB Pages & Counters", `${hdr.db_page_count} pages · change_counter=${hdr.change_counter} · schema_cookie=${hdr.schema_cookie}`);
    } else {
      addSpecRow(btreeBox, "Main DB", "Not yet initialized");
    }
    for (const pg of snap.btree_pages) {
      addSpecRow(
        btreeBox,
        `Page ${pg.page_no} (${pg.kind})`,
        `${pg.cell_count} cells · content @ 0x${pg.cell_content_start.toString(16)} · ${pg.cells[0]?.preview ?? "empty"}`
      );
    }
  }

  // SHM summary card
  const shmBox = document.getElementById("shm-summary");
  if (shmBox) {
    shmBox.replaceChildren();
    const shm = snap.shm;
    if (shm) {
      addSpecRow(shmBox, "walIndexHdr[0] == [1]", shm.headers_match ? `agree (iChange=${shm.header_0.i_change})` : "DIVERGED");
      addSpecRow(shmBox, "mxFrame / nPage", `${shm.header_0.mx_frame} / ${shm.header_0.n_page}`);
      addSpecRow(
        shmBox,
        "aReadMark[0..4]",
        "[" + shm.ckpt_info.read_marks.map((m) => (m === 0xffffffff ? "UNUSED" : String(m))).join(", ") + "]"
      );
      addSpecRow(shmBox, "nBackfill / Attempted", `${shm.ckpt_info.n_backfill} / ${shm.ckpt_info.n_backfill_attempted}`);
    } else {
      addSpecRow(shmBox, "WAL-Index (-shm)", "Unmapped / empty");
    }
  }

  // Live architecture & bundle spec table below drawers
  const specBox = document.getElementById("live-spec-card");
  if (specBox) {
    specBox.replaceChildren();
    addSpecRow(specBox, "SQLite Engine", "SQLite 3.49.2 C amalgamation + Rust WASM (wasm32-wasip1)");
    addSpecRow(
      specBox,
      "Standalone .wasm (<1.1 MB budget)",
      `${(meta.rawBytes / 1024).toFixed(1)} KiB (${meta.rawBytes.toLocaleString()} B optimized)`
    );
    addSpecRow(
      specBox,
      "Embedded JS module (base64)",
      `${(meta.b64JsBytes / 1024).toFixed(1)} KiB raw · ${(meta.gzipBytes / 1024).toFixed(1)} KiB gzip · ${(meta.brotliBytes / 1024).toFixed(1)} KiB brotli`
    );
    addSpecRow(
      specBox,
      "Live arena bytes",
      `main.db ${snap.main_db_len.toLocaleString()} B · -wal ${snap.wal_len.toLocaleString()} B · -shm ${snap.shm_len.toLocaleString()} B`
    );
    addSpecRow(specBox, "Page / Frame geometry", "4,096 B page · 32 B WAL header · 4,120 B frame · 136 B SHM header");
    addSpecRow(specBox, "Network & CSP", "0 external requests · 0 fetch/XHR · connect-src 'none' · offline WOFF2");
  }
}
