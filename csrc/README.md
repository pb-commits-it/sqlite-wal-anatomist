# C Sources & SQLite 3.49.2 Provenance

- `anatomist_vfs.h`, `anatomist_arena.c`, `anatomist_vfs.c`, `anatomist_query.c`, `anatomist_runtime.c` implement the instrumented in-memory `sqlite3_vfs` (`iVersion = 2`), per-handle multi-connection `xShmLock` conflict tracking, VFS syscall tracing, SQL authorizer, and crash-recovery simulation.
- Upstream SQLite `3.49.2` public-domain amalgamation (`sqlite3.c`, `sqlite3.h`) is fetched by `scripts/install_toolchain.sh sqlite` from `https://www.sqlite.org/2025/sqlite-amalgamation-3490200.zip` (Archive SHA-256 `921fc725517a694df7df38a2a3dfede6684024b5788d9de464187c612afb5918`, Archive SHA3-256 `fad307cde789046256b4960734d7fec6b31db7f5dc8525474484885faf82866c`) and strictly verified against `SQLITE_SHA256.txt` before compilation in `build.rs`.
