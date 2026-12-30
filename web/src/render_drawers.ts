import { EngineSnapshot } from "./types";
import { WasmBundleMeta } from "./wasm_bridge";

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

export function renderLiveSpecCard(snap: EngineSnapshot, meta: WasmBundleMeta): void {
  const specBox = document.getElementById("live-spec-card");
  if (!specBox) return;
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
  const pgSz = snap.db_header?.page_size ?? snap.wal?.header.page_size ?? 4096;
  addSpecRow(
    specBox,
    "Page / Frame geometry",
    `${pgSz.toLocaleString()} B page · 32 B WAL header · ${(24 + pgSz).toLocaleString()} B frame · 136 B SHM header`
  );
  addSpecRow(
    specBox,
    "Network & CSP",
    "0 external requests · 0 fetch/XHR · connect-src 'none' · offline WOFF2"
  );
}
