# sqlite-wal-anatomist

Frame-by-frame SQLite 3 Write-Ahead Log (`-wal`), WAL-index (`-shm`), and 4 KB B-tree page inspector running compiled SQLite 3 in WebAssembly over an instrumented in-memory `sqlite3_vfs`.

## Architecture

- `crates/wal-anatomist-wasm` — Pure-Rust binary decoders for SQLite 3 main database headers and B-tree pages, `-wal` rolling `(s0, s1)` checksum chains, and `-shm` dual `walIndexHdr` / `aReadMark[0..4]` structures, plus the WASM FFI layer.
- `csrc/` — Vendored public-domain SQLite 3 amalgamation (`3.49.2`) and custom instrumented `anatomist_vfs` (`iVersion = 2`, multi-connection `xShmLock` conflict tracking, VFS syscall tracing, and power-cut simulation).
- `scripts/verify.sh` — Local verification entrypoint (formatting, clippy on Rust `1.85.0`, tests, and security checks).

## Quick Verification

```bash
./scripts/verify.sh
```

## License

MIT (`LICENSE`). SQLite 3 amalgamation source (`csrc/sqlite3.c`, `csrc/sqlite3.h`) is dedicated to the public domain by its authors.
