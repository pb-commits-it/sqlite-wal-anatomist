# sqlite-wal-anatomist

Real SQLite 3.49.2 compiled to WebAssembly over a 6-connection instrumented in-memory `sqlite3_vfs`, paired with pure-Rust binary decoders and an offline static inspector for Write-Ahead Log (`-wal`) checksum chains, WAL-index (`-shm`) multi-reader pins, 4-mode checkpoint contention, local `.db`/`.wal` crash-fixture I/O, and dynamic-page-size B-tree layouts.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="sqlite-wal-anatomist v0.2 four-stage WASM architecture, WAL recovery and multi-reader boundary, and measured CPU latencies" src="assets/architecture-light.svg">
</picture>

## Why This Exists

SQLite's Write-Ahead Log is widely deployed yet opaque when failures happen:

1. **Silent tail discard on restart:** SQLite protects `-wal` frames with header salts and a cumulative rolling `(s0, s1)` checksum verified in strict `walDecodeFrame` order: **(1) salt match -> (2) `page_no != 0` -> (3) rolling `(s0, s1)` checksum**. Mutating a frame salt halts at check #1 even though salts at `[+8..+16)` are outside `(s0, s1)`, while flipping a single payload bit invalidates frame $k$ and every subsequent frame chained off it; on restart, `walIndexRecover()` silently stops at frame $k - 1$ and replays only up to the last commit frame in the valid prefix.
2. **Multi-reader checkpoint starvation & `WAL_NREADER` slot sharing:** SQLite exposes 5 `aReadMark[0..4]` slots (`READ0` fixed at `0` for `main.db` readers, plus 4 dynamic slots `READ1..READ4`). When `R1..R4` occupy `READ1..READ4` behind `mxFrame`, a 5th reader `R5` succeeds via `walTryBeginRead` by sharing `READ4` (holding `READ4`'s lower `read_mark_frame` while seeing the newest `snapshot_frame`), keeping `nBackfill` capped and `TRUNCATE` blocked (`SQLITE_BUSY`) until `R5` commits. A stale pinned reader attempting to write receives deterministic `SQLITE_BUSY_SNAPSHOT` (`rc=5`, extended `517`) while preserving its snapshot.
3. **Checkpoint mode divergence under contention:** Under an active uncommitted writer holding `WRITE`, `FULL`, `RESTART`, and `TRUNCATE` downgrade to a `PASSIVE` backfill (writing the same `main.db` pages and advancing `nBackfill`) before returning `SQLITE_BUSY (5)` on `WRITE`. Under a tip-pinned reader (`aReadMark[1] == mxFrame`), `PASSIVE` and `FULL` return `SQLITE_OK (0)` while `RESTART` and `TRUNCATE` return `SQLITE_BUSY (5)` on `READ1`. And `READ0` readers allow `TRUNCATE` when `nBackfill == mxFrame`, blocking it only indirectly once new WAL frames land ahead of `nBackfill`.

`sqlite-wal-anatomist` v0.2 runs the unmodified public-domain SQLite `3.49.2` C amalgamation inside WebAssembly with zero backend and zero runtime network calls, letting you simulate 6 connections (`Conn A` writer + `R1..R5` readers/checkpointer), inject torn-sector/salt-mismatch/zero-page faults with byte-level XOR diffs, compare all 4 checkpoint modes side by side, and export/import local `.db` + `.wal` crash fixtures byte by byte.

## Architecture & Key Design Decisions

- **Unmodified SQLite 3.49.2 C amalgamation (`csrc/`):** Fetched and strictly SHA-256 verified (`csrc/SQLITE_SHA256.txt`) at build time (`SQLITE_OS_OTHER=1`, `SQLITE_THREADSAFE=0`, `SQLITE_OMIT_LOAD_EXTENSION=1`, `SQLITE_ENABLE_DBSTAT_VTAB=1`, `SQLITE_DEFAULT_MEMSTATUS=1`). Compiled with pinned `wasi-sdk-25.0` to `wasm32-wasip1` and optimized with pinned `binaryen` `version_123` (`wasm-opt -Oz`). Every opened connection sets `SQLITE_DBCONFIG_DEFENSIVE=1`, `SQLITE_DBCONFIG_TRUSTED_SCHEMA=0`, `SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE=1` (preserving `-wal` even when the last connection closes), and `PRAGMA cell_size_check = ON`.
- **Instrumented 6-connection `anatomist_vfs` (`csrc/anatomist_vfs.c`, `anatomist_arena.c`, `anatomist_query.c`, `anatomist_runtime.c`):**
  - Implements `sqlite3_vfs` (`iVersion = 2`) and `sqlite3_io_methods` (`iVersion = 2`) with `6` connections (`32` handles, widened 32-bit `shared_holders[8]`), per-handle connection ownership (`handle_conn_slot[32]`), per-connection `xShmLock` BUSY probe counters, live snapshot-frame capture on `READ0..READ4` grants, dual working vs durable (`xSync`-ed) arena buffers, and a 512-entry VFS syscall ring buffer.
  - Records exact checkpoint metrics in `AnatomistCkptStats` (`main_pages_written`, `wal_truncated`, `locks_ok_mask`, and full-range multi-slot `locks_busy_mask`) directly inside `vfs_write`/`vfs_truncate`/`vfs_shm_lock` so large checkpoints overflowing the 512-entry display ring never lose write or lock telemetry.
  - Provides `anatomist_c_inject_fault` (bit flip, 512 B torn sector, mid-frame truncation, salt mismatch, zero page) with wasm32 64-bit/division frame bounds and no-op mutation guards, plus an atomic two-phase `anatomist_c_load_arena` loader that pre-validates and pre-allocates work+sync buffers before touching the live arena, running bounded `PRAGMA quick_check(1)` on recovery and power-cut replay.
- **Pure-Rust binary decoders (`crates/wal-anatomist-wasm/src/`, `#![deny(unsafe_code)]`):**
  - `btree.rs` + `record.rs`: 100-byte DB header, dynamic `512..=65536 B` table/index leaf & interior B-tree pages, big-endian Huffman varints, SQLite overflow-page local payload calculation (`X`/`M`/`K`), and cell record previews.
  - `wal.rs`: 32-byte WAL header (`0x377f0682` LE / `0x377f0683` BE), 24-byte frame headers (4,120-byte frames at 4 KB page size), exact SQLite 3.49.2 `walDecodeFrame` validation order (`salt -> page_no != 0 -> rolling (s0, s1)`), on-demand `FrameChecksumDiff` (seed -> header mid -> expected vs stored byte XOR, salt XOR, 512 B sector checkpoints), and bounded `diff_wal_bytes` runs.
  - `shm.rs`: dual 48-byte `WalIndexHdr` copies (`[0..96)`) with native-endian checksum verification and 40-byte `WalCkptInfo` (`nBackfill`, `aReadMark[0..5]`, `aLock[0..8]`, `nBackfillAttempted`).
  - `engine.rs` + `wasm_api.rs`: fallible sequential `try_reserve_exact` snapshot decoding (peak scratch `<= 4 MiB`), zero null-slice UB on `.db`-only imports, and additive WASM exports.
- **Offline static UI (`web/`):** Zero runtime third-party dependencies, bundled local `.woff2` fonts (`Instrument Serif`, `Inter Tight`, `IBM Plex Mono`), light (`#EDEBE6`) and dark (`#0A1834`) themes, single-row horizontally scrolling 24-frame windowed hero strip (`heroBottom <= 900px` at `1440x900` even on large imported WALs), deterministic URL flags (`?theme=light|dark&still=1&scenario=torn-frame|reader-pin|multi-reader|stale-salt|mid-truncate`), local-only `File.arrayBuffer()` + `Blob` fixture import/export, and strict CSP (`default-src 'self'; connect-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; object-src 'none';`). Because `connect-src 'none'` blocks even same-origin `fetch()`, the compiled `.wasm` binary is embedded in a same-origin static JS module (`web/dist/wal-wasm.js`) so the page executes with `0` `fetch`/`XHR` requests and `0` external requests. When self-hosting behind an HTTP server or CDN, add an HTTP `Content-Security-Policy: frame-ancestors 'none'` response header (meta CSP tags cannot set `frame-ancestors`).

## Measured Bundle Sizes & CPU Benchmarks (`v0.2.0`)

Recorded on Linux x86_64 (`AMD Ryzen 7 9700X 8-Core Processor`, 16 threads, Node `v24.8.0`, Rust `1.85.0`, `wasi-sdk-25.0`, `binaryen version_123`) on `2026-12-30`. GPU: **not measured (CPU only)**.

### Artifact Sizes

| Artifact | Measured Size | Budget / Notes |
|---|---:|---|
| Standalone `.wasm` (`dist/wal_anatomist.wasm`, `wasm-opt -Oz`) | **746,839 B (729.3 KiB)** | `< 1.1 MB` budget applies here (`856,935 B` before `wasm-opt`; `> 353 KiB` headroom) |
| Embedded JS WASM module (`web/dist/wal-wasm.js`, uncompressed base64) | **995,921 B (972.6 KiB)** | Base64 expansion (~1.33x) to keep CSP `connect-src 'none'` |
| Embedded JS WASM module transfer (gzip -9 / brotli -11) | **431.0 KiB gzip / 362.3 KiB brotli** | `441,379 B` gzip · `370,997 B` brotli |
| Application JS (`web/dist/app.js`) | **65,424 B (63.9 KiB)** | `19,492 B` gzipped (`19.0 KiB`) |
| Stylesheet (`web/dist/styles.css`) + HTML (`web/dist/index.html`) | **19,905 B + 19,126 B** | Local offline `.woff2` fonts: `159.9 KiB` (`163,736 B`) across 8 weights |

### Runtime CPU Latency, Memory Headroom & Verification Gates

| Measurement | Result | Spread / Verification |
|---|---|---|
| Cold `WebAssembly.instantiate` + `anatomist_init(4096)` (`n = 20`) | **2.30 ms** p50 | p95 `10.92 ms` (range `1.65–10.92 ms`) |
| Single SQL commit + Rust WAL/SHM/B-tree decode (`n = 100`) | **0.21 ms** p50 | p95 `0.28 ms` (range `0.15–0.50 ms`) |
| `walIndexRecover()` power-cut recovery, 5-frame torn WAL (`n = 20`) | **0.38 ms** p50 | p95 `0.74 ms` (range `0.27–0.74 ms`) |
| `walIndexRecover()` power-cut recovery, 50-frame WAL (`n = 20`) | **0.81 ms** p50 | p95 `1.15 ms` (range `0.74–1.15 ms`) |
| 4-mode side-by-side checkpoint comparison (`n = 20`) | **5.99 ms** p50 | p95 `8.09 ms` (range `5.35–8.09 ms`) |
| Local `.db` + `.wal` fixture import + `walIndexRecover()` + `quick_check(1)` (`n = 20`) | **0.23 ms** p50 | p95 `0.79 ms` (range `0.15–0.79 ms`) |
| Sequential `4 MiB + 4 MiB` double-import WASM stress test (`n = 2`) | **rc = 0 / 0** (no trap) | High-water linear memory `45.38 MiB` (`47,579,136 B`) inside `64 MiB` ceiling (`18.6 MiB` headroom) |
| Desktop `1440×900` hero headroom (`heroBottom <= 900px`) | **343–372 px headroom** | `torn-frame` / `stale-salt` / `comparator`: `528px` (`372px`); `multi-reader+R5`: `548px` (`352px`); `31-frame WAL`: `557px` (`343px`) |
| Expanded CDP + `axe-core` suite (6 viewports × 2 themes × 4 tabs + 12 v0.2 scenarios) | **48/48 tabs + 12/12 scenarios PASS** | Automated in `./scripts/verify.sh`; `0px` overflow, `0` `<44px` controls, `0` console errors, `0` external/fetch reqs, `0` `axe-core` violations, keyboard nav + `2/2` SVG plates |
| GPU acceleration | **not measured** | CPU-only build and verification |

## Security & Untrusted Input Hardening

- **Engine isolation:** `SQLITE_DBCONFIG_DEFENSIVE=1`, `SQLITE_DBCONFIG_TRUSTED_SCHEMA=0`, `SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE=1`, `PRAGMA cell_size_check = ON`, bounded `PRAGMA quick_check(1)` on recovery/import, `SQLITE_MAX_ATTACHED=0`, and a `sqlite3_set_authorizer` allowlist block `ATTACH`, `DETACH`, and mutating engine pragmas (`journal_mode`, `locking_mode`, `writable_schema`, `wal_autocheckpoint`, `cache_size`).
- **Memory & CPU DoS caps:** `SQLITE_DEFAULT_MEMSTATUS=1` with `sqlite3_soft_heap_limit64(16 MiB)` and `sqlite3_hard_heap_limit64(32 MiB)`, `64 MiB` WASM linear-memory ceiling (`--max-memory=67108864` in `.cargo/config.toml`), `500,000`-step `sqlite3_progress_handler` budget for runaway recursive CTEs, `4 MiB` main/WAL arena caps (`12 MiB` raw `.walbundle.json` cap + `4 MiB` decoded file checks), `64 KiB` SQL length cap, and UTF-8/BLOB-safe JSON serialization with explicit truncation.
- **Supply chain:** All external downloads (`sqlite-amalgamation-3490200.zip`, `wasi-sdk-25.0`, `binaryen version_123`, `gitleaks v8.30.1`, `cargo-audit v0.23.0`) are SHA-256 verified before use (`scripts/install_toolchain.sh`, `crates/wal-anatomist-wasm/build.rs`), and `./scripts/security.sh` runs secret and dependency audits locally.

## Verification

Requirements: Rust `1.85.0` (`wasm32-wasip1`, `rustfmt`, `clippy`), `cc`, `ar`, Node `22+`, `npm`, Python 3, `curl`, `sha256sum`, `tar`, `flock`, and Google Chrome/Chromium.

```bash
# Full local verification + security scans
./scripts/verify.sh && ./scripts/security.sh

# Strict air-gapped / offline verification (zero curl, zero npm registry, cargo --offline)
./scripts/verify.sh --offline
```

- `./scripts/verify.sh` verifies the pinned SQLite `3.49.2` amalgamation SHA-256, runs `cargo fmt --check`, `cargo clippy -D warnings`, native Rust workspace tests (31 tests), builds the `<1.1 MB` WASM bundle and offline web bundle, verifies font provenance, OFL notices, SVG XML metadata, offline scripts, and README parity (`tools/test_assets_and_docs.mjs` T1–T9), and runs headless Node WASM tests (including the sequential `4 MiB + 4 MiB` stress test), Chrome DOM + interactive scenario/fixture tests, and the 48-tab + 12-scenario CDP + `axe-core` + SVG headroom suite.
- `./scripts/verify.sh --offline` (or `ANATOMIST_OFFLINE=1`) forbids all `curl` fetches, runs Cargo with `--offline --locked`, verifies pre-seeded `.toolchain/{sqlite3,wasi-sdk,binaryen}` artifacts against pinned SHA-256 digests, and uses existing `web/node_modules` matching `web/package-lock.json` (failing fast if any required cache artifact is missing).
- `./scripts/security.sh` installs SHA-256-pinned scanners and runs `gitleaks dir`, `gitleaks git`, `cargo-audit`, and `npm audit --audit-level=high` on `web/`. Note that `./scripts/security.sh` requires network access by design to fetch RustSec and npm advisory databases (while `gitleaks dir` / `gitleaks git` work completely offline once `.toolchain/bin/gitleaks` is seeded).
- Bare `cargo test` / `cargo clippy` invocations require the SHA-256-verified SQLite `3.49.2` amalgamation first via `./scripts/install_toolchain.sh sqlite` (or `ANATOMIST_SQLITE_DIR=/path/to/sqlite3`). Optional environment overrides: `CARGO_TARGET_DIR` (external Rust target directory), `ANATOMIST_SQLITE_DIR`, `ANATOMIST_WASI_SDK`, `ANATOMIST_BINARYEN_DIR`, `ANATOMIST_OFFLINE=1`, `CHROME_BIN` (Chrome/Chromium binary path), and `CHROME_LOCK_FILE` (lock file for serialized headless Chrome runs).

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
- **512-entry VFS event ring overflow & dual-use checkpointer slot:** Deriving checkpoint metrics from the display ring loses `main.db` write counts on >250-frame checkpoints, and binding live checkpoint buttons unconditionally to slot 5 causes `SQLITE_LOCKED` whenever `R5` is pinned. Direct C `AnatomistCkptStats` counters with full-range multi-slot conflict bitmasks plus idle-slot selection (`slot 5` when idle, `slot 0` fallback when `R5` is pinned, surfacing `SQLITE_LOCKED` only when both hold open transactions) fixed both cleanly.

## License

MIT (`LICENSE`).

### Third-Party Assets

- Upstream SQLite `3.49.2` amalgamation (`sqlite3.c`, `sqlite3.h`, verified against `csrc/SQLITE_SHA256.txt`) is dedicated to the public domain by its authors.
- Bundled web fonts (`web/fonts/*.woff2`, also embedded with `<metadata id="font-license">` notices in `assets/architecture-{light,dark}.svg`) — **Instrument Serif**, **Inter Tight**, and **IBM Plex Mono** — are redistributed under the **SIL Open Font License 1.1** (`web/fonts/OFL-LICENSE.txt`; upstream sources, versions, and SHA-256 digests in `web/fonts/PROVENANCE.txt`).
