# sqlite-wal-anatomist

Real SQLite 3.49.2 compiled to WebAssembly over an instrumented in-memory `sqlite3_vfs`, paired with pure-Rust binary decoders and an offline static inspector for Write-Ahead Log (`-wal`) checksum chains, WAL-index (`-shm`) reader pins, and 4 KB B-tree pages.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="sqlite-wal-anatomist four-stage WASM architecture, torn-frame WAL recovery boundary, and measured CPU latencies" src="assets/architecture-light.svg">
</picture>

## Why This Exists

SQLite's Write-Ahead Log is widely deployed yet opaque when failures happen:

1. **Silent tail discard on restart:** SQLite protects `-wal` frames with a cumulative rolling `(s0, s1)` checksum and header salts. Flipping a single bit in frame $k$ invalidates frame $k$ and every subsequent frame chained off it; on restart, `walIndexRecover()` silently stops at frame $k - 1$ and replays only up to the last commit frame in the valid prefix.
2. **Checkpoint starvation from pinned readers:** A long-running reader holding `aReadMark[k]` in the 136-byte `-shm` WAL-index prevents `TRUNCATE` checkpoints from resetting `-wal` (`SQLITE_BUSY` / partial `nBackfill`), allowing WAL files to grow without bound until that reader commits.

`sqlite-wal-anatomist` runs the unmodified public-domain SQLite `3.49.2` C amalgamation inside WebAssembly with zero backend and zero runtime network calls, letting you run multi-connection SQL (`Conn A` writer + `Conn B` pinned reader), flip any byte in `-wal` or `main.db`, cut power mid-commit, and inspect real SQLite recovery byte by byte.

## Architecture & Key Design Decisions

- **Unmodified SQLite 3.49.2 C amalgamation (`csrc/`):** Fetched and strictly SHA-256 verified (`csrc/SQLITE_SHA256.txt`) at build time (`SQLITE_OS_OTHER=1`, `SQLITE_THREADSAFE=0`, `SQLITE_OMIT_LOAD_EXTENSION=1`, `SQLITE_ENABLE_DBSTAT_VTAB=1`, `SQLITE_DEFAULT_MEMSTATUS=1`). Compiled with pinned `wasi-sdk-25.0` to `wasm32-wasip1` and optimized with pinned `binaryen` `version_123` (`wasm-opt -Oz`).
- **Instrumented `anatomist_vfs` (`csrc/anatomist_vfs.c`, `anatomist_arena.c`, `anatomist_query.c`, `anatomist_runtime.c`):**
  - Implements `sqlite3_vfs` (`iVersion = 2`) and `sqlite3_io_methods` (`iVersion = 2`) with dual working vs durable (`xSync`-ed) arena buffers and a 512-entry VFS syscall ring buffer (`xOpen`, `xRead`, `xWrite`, `xSync`, `xTruncate`, `xLock`, `xShmMap`, `xShmLock`, `xShmUnmap`).
  - Tracks per-handle shared bitmasks (`shared_holders[8]`) and exclusive owners (`excl_holder[8]`) across all `8` `SQLITE_SHM_NLOCK` slots (`WRITE`, `CKPT`, `RECOVER`, `READ0..READ4`) so `Conn B`'s active read snapshot genuinely causes `Conn A`'s `sqlite3_wal_checkpoint_v2(..., SQLITE_CHECKPOINT_TRUNCATE)` to return `SQLITE_BUSY` with partial `nBackfill` until `Conn B` commits.
  - Simulates abrupt power loss (`anatomist_simulate_power_cut`) by rolling main/WAL arenas strictly back to durable `xSync`-ed bytes, closing handles without clean checkpointing, wiping volatile `-shm`, reopening `Conn 0`, and executing a query so real SQLite runs `walIndexRecover()`.
- **Pure-Rust binary decoders (`crates/wal-anatomist-wasm/src/`):**
  - `btree.rs` + `record.rs`: 100-byte DB header, 4 KB table/index leaf & interior B-tree pages, big-endian Huffman varints, SQLite overflow-page local payload calculation (`X`/`M`/`K`), and cell record previews.
  - `wal.rs`: 32-byte WAL header (`0x377f0682` LE / `0x377f0683` BE), 24-byte frame headers (4,120-byte frames at 4 KB page size), rolling `walChecksumBytes` verification, zero-page and salt-mismatch detection, and exact `ByteSpan` offset maps.
  - `shm.rs`: dual 48-byte `WalIndexHdr` copies (`[0..96)`) with native-endian checksum verification and 40-byte `WalCkptInfo` (`nBackfill`, `aReadMark[0..5]`, `aLock[0..8]`, `nBackfillAttempted`).
- **Offline static UI (`web/`):** Zero runtime third-party dependencies, bundled local `.woff2` fonts (`Instrument Serif`, `Inter Tight`, `IBM Plex Mono`), light (`#EDEBE6`) and dark (`#0A1834`) themes, `?theme=light|dark&still=1&scenario=torn-frame|reader-pin|mid-truncate` deterministic URL flags, and strict CSP (`default-src 'self'; connect-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; object-src 'none';`). Because `connect-src 'none'` blocks even same-origin `fetch()`, the compiled `.wasm` binary is embedded in a same-origin static JS module (`web/dist/wal-wasm.js`) so the page executes with `0` `fetch`/`XHR` requests and `0` external requests. When self-hosting behind an HTTP server or CDN, add an HTTP `Content-Security-Policy: frame-ancestors 'none'` response header (meta CSP tags cannot set `frame-ancestors`).

## Measured Bundle Sizes & CPU Benchmarks

Recorded on Linux x86_64 (`AMD Ryzen 7 9700X 8-Core Processor`, 16 threads, Node `v24.8.0`, Rust `1.85.0`, `wasi-sdk-25.0`, `binaryen version_123`). GPU: **not measured (CPU only)**.

### Artifact Sizes

| Artifact | Measured Size | Budget / Notes |
|---|---:|---|
| Standalone `.wasm` (`dist/wal_anatomist.wasm`, `wasm-opt -Oz`) | **716,432 B (699.6 KiB)** | `< 1.1 MB` budget applies here (`820,618 B` before `wasm-opt`) |
| Embedded JS WASM module (`web/dist/wal-wasm.js`, uncompressed base64) | **955,377 B (933.0 KiB)** | Base64 expansion (~1.33x) to keep CSP `connect-src 'none'` |
| Embedded JS WASM module transfer (gzip -9 / brotli -11) | **413.3 KiB gzip / 348.0 KiB brotli** | `423,244 B` gzip · `356,359 B` brotli |
| Application JS (`web/dist/app.js`) | **32,220 B (31.5 KiB)** | `10,707 B` gzipped (`10.5 KiB`) |
| Stylesheet (`web/dist/styles.css`) + HTML (`web/dist/index.html`) | **19,887 B + 17,038 B** | Local offline `.woff2` fonts: `159.9 KiB` (`163,736 B`) across 8 weights |

### Runtime CPU Latency & Verification Gates

| Measurement | Result | Spread / Verification |
|---|---|---|
| Cold `WebAssembly.instantiate` + `anatomist_init(4096)` (`n = 20`) | **6.11 ms** p50 | p95 `41.64 ms` (range `3.00–41.64 ms`) |
| Single SQL commit + Rust WAL/SHM/B-tree decode (`n = 100`) | **0.23 ms** p50 | p95 `1.66 ms` (range `0.18–4.30 ms`) |
| `walIndexRecover()` power-cut recovery, 5-frame torn WAL (`n = 20`) | **0.42 ms** p50 | p95 `6.14 ms` (range `0.33–6.14 ms`) |
| `walIndexRecover()` power-cut recovery, 50-frame WAL (`n = 20`) | **1.02 ms** p50 | p95 `4.77 ms` (range `0.87–4.77 ms`) |
| 12-state CDP verification (6 viewports × light/dark) | **12/12 PASS** | Automated in `./scripts/verify.sh`; `0px` overflow, `0` console errors, `0` external/fetch reqs, `0` `axe-core` violations |
| DejaVu-only `ubuntu:24.04` container check *(measured 2026-12-23)* | **12/12 PASS** | `docker run ubuntu:24.04` with only `fonts-dejavu-core` + `verify_ui_cdp.mjs`; `73/73` SVG texts `>= 8%` headroom |
| Lighthouse `13.9.1` *(measured 2026-12-23, light + dark)* | **Desktop 1.00 / 1.00 / 1.00** · **Mobile 0.99 / 1.00 / 1.00** | Perf / Accessibility / Best Practices against Brotli-compressed `127.0.0.1` server; `0.000` CLS |
| GPU acceleration | **not measured** | CPU-only build and verification |

## Security & Untrusted Input Hardening

- **Engine isolation:** `SQLITE_DBCONFIG_DEFENSIVE=1`, `SQLITE_DBCONFIG_TRUSTED_SCHEMA=0`, `SQLITE_MAX_ATTACHED=0`, and a `sqlite3_set_authorizer` allowlist block `ATTACH`, `DETACH`, and mutating engine pragmas (`journal_mode`, `locking_mode`, `writable_schema`, `wal_autocheckpoint`, `cache_size`).
- **Memory & CPU DoS caps:** `SQLITE_DEFAULT_MEMSTATUS=1` with `sqlite3_soft_heap_limit64(16 MiB)` and `sqlite3_hard_heap_limit64(32 MiB)`, `64 MiB` WASM linear-memory ceiling (`--max-memory=67108864` in `.cargo/config.toml`), `500,000`-step `sqlite3_progress_handler` budget for runaway recursive CTEs, `4 MiB` main/WAL arena caps, `64 KiB` SQL length cap, and UTF-8/BLOB-safe JSON serialization with explicit truncation.
- **Supply chain:** All external downloads (`sqlite-amalgamation-3490200.zip`, `wasi-sdk-25.0`, `binaryen version_123`, `gitleaks v8.30.1`, `cargo-audit v0.23.0`) are SHA-256 verified before use (`scripts/install_toolchain.sh`, `crates/wal-anatomist-wasm/build.rs`), and `./scripts/security.sh` runs secret and dependency audits locally.

## Verification

Requirements: Rust `1.85.0` (`wasm32-wasip1`, `rustfmt`, `clippy`), `cc`, `ar`, Node `22+`, `npm`, Python 3, `curl`, `sha256sum`, `tar`, `flock`, and Google Chrome/Chromium.

```bash
./scripts/verify.sh && ./scripts/security.sh
```

- `./scripts/verify.sh` verifies the pinned SQLite `3.49.2` amalgamation SHA-256, runs `cargo fmt --check`, `cargo clippy -D warnings`, native Rust workspace tests, builds the `<1.1 MB` WASM bundle and offline web bundle, verifies font provenance, OFL notices, SVG XML metadata, and README numeric parity (`tools/test_assets_and_docs.mjs`), and runs headless WASM tests, Chrome DOM + Hex Loupe/frame-selector inspector tests, and the 12-state CDP + `axe-core` + SVG headroom suite.
- `./scripts/security.sh` installs SHA-256-pinned scanners and runs `gitleaks dir`, `gitleaks git`, `cargo-audit`, and `npm audit --audit-level=high` on `web/`.
- Bare `cargo test` / `cargo clippy` invocations require the SHA-256-verified SQLite `3.49.2` amalgamation first via `./scripts/install_toolchain.sh sqlite` (or `ANATOMIST_SQLITE_DIR=/path/to/sqlite3`). Optional environment overrides: `CARGO_TARGET_DIR` (external Rust target directory), `CHROME_BIN` (Chrome/Chromium binary path), and `CHROME_LOCK_FILE` (lock file for serialized headless Chrome runs). For air-gapped verification, pre-populate `.toolchain/{sqlite3,wasi-sdk,binaryen,bin}` (checked by SHA-256 stamps without network fetches) and `web/node_modules` from `web/package-lock.json`.

```bash
# Reproduce CPU latency benchmarks
node tools/bench_wasm.mjs dist/wal_anatomist.wasm

# Regenerate light/dark WOFF2-embedded SVG architecture plates
node tools/generate_plates.mjs
```

To open the interactive app locally on loopback (`127.0.0.1`):

```bash
python3 -m http.server 8080 --bind 127.0.0.1 --directory web/dist
```

## What Did Not Work on the First Pass

- **Bare `wasm32-unknown-unknown` C compilation:** SQLite's amalgamation requires standard libc headers (`<stdlib.h>`, `<string.h>`, `<stdio.h>`, `<time.h>`) and `sqlite3_os_init` hooks; switching to pinned `wasi-sdk-25.0` targeting `wasm32-wasip1` with a tiny 15-function WASI preview1 shim solved this cleanly with zero host `sudo`.
- **Sector-padded duplicate WAL frames:** Without `SQLITE_IOCAP_POWERSAFE_OVERWRITE` in `xDeviceCharacteristics`, SQLite emits two WAL frames per single-page commit to pad disk sectors; enabling PSOW matches modern SQLite defaults (`SQLITE_DEFAULT_PSOW=1`) so each commit emits exactly one 4,120-byte frame per dirty page.
- **`SQLITE_DEFAULT_MEMSTATUS=0` silently disables `sqlite3_hard_heap_limit64`:** Compiling with `MEMSTATUS=0` bypasses SQLite's heap accounting, rendering hard heap limits a no-op; enabling `SQLITE_DEFAULT_MEMSTATUS=1` + `sqlite3_config(SQLITE_CONFIG_MEMSTATUS, 1)` restored strict `SQLITE_NOMEM` enforcement with regression coverage in both native and WASM test suites.

## License

MIT (`LICENSE`).

### Third-Party Assets

- Upstream SQLite `3.49.2` amalgamation (`sqlite3.c`, `sqlite3.h`, verified against `csrc/SQLITE_SHA256.txt`) is dedicated to the public domain by its authors.
- Bundled web fonts (`web/fonts/*.woff2`, also embedded with `<metadata id="font-license">` notices in `assets/architecture-{light,dark}.svg`) — **Instrument Serif**, **Inter Tight**, and **IBM Plex Mono** — are redistributed under the **SIL Open Font License 1.1** (`web/fonts/OFL-LICENSE.txt`; upstream sources, versions, and SHA-256 digests in `web/fonts/PROVENANCE.txt`).
