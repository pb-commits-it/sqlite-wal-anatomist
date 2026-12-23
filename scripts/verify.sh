#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

export PATH="${ROOT}/.toolchain/bin:${HOME}/.cargo/bin:${PATH}"

CARGO_TC=""
if command -v rustup >/dev/null 2>&1 && rustup toolchain list | grep -q '^1\.85\.0'; then
  CARGO_TC="+1.85.0"
fi

echo "==> Ensure & verify pinned SQLite 3.49.2 amalgamation SHA-256"
"${ROOT}/scripts/install_toolchain.sh" sqlite
(cd "${ROOT}/.toolchain/sqlite3" && sha256sum -c "${ROOT}/csrc/SQLITE_SHA256.txt")

echo "==> Rust format check (${CARGO_TC:-default})"
cargo ${CARGO_TC} fmt --all -- --check

echo "==> Rust clippy (${CARGO_TC:-default})"
cargo ${CARGO_TC} clippy --workspace --all-targets --locked -- -D warnings

echo "==> Rust native workspace tests (${CARGO_TC:-default})"
cargo ${CARGO_TC} test --workspace --locked

echo "==> Build standalone WASM bundle (<1.1 MB)"
"${ROOT}/scripts/build_wasm.sh"

echo "==> Headless Node.js WASM recovery & multi-connection SHM lock tests"
node "${ROOT}/tools/test_wasm_headless.mjs" "${ROOT}/dist/wal_anatomist.wasm"

if [ -x "${ROOT}/.toolchain/bin/gitleaks" ]; then
  echo "==> gitleaks dir & git"
  gitleaks dir --redact --exit-code 1 --no-banner "${ROOT}"
  gitleaks git --redact --exit-code 1 --no-banner "${ROOT}"
fi

if [ -x "${ROOT}/.toolchain/bin/cargo-audit" ]; then
  echo "==> cargo audit"
  cargo-audit audit
fi

echo "verify.sh: ALL CHECKS PASSED"
