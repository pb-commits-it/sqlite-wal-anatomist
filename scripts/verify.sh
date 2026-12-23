#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

export PATH="${ROOT}/.toolchain/bin:${HOME}/.cargo/bin:${PATH}"

CARGO_TC=""
if command -v rustup >/dev/null 2>&1 && rustup toolchain list | grep -q '^1\.85\.0'; then
  CARGO_TC="+1.85.0"
fi

echo "==> Ensure & strictly verify pinned SQLite 3.49.2 amalgamation SHA-256"
"${ROOT}/scripts/install_toolchain.sh" sqlite
(cd "${ROOT}/.toolchain/sqlite3" && sha256sum --strict -c "${ROOT}/csrc/SQLITE_SHA256.txt")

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

echo "==> Build offline static web bundle (TypeScript + esbuild + embedded WASM)"
if [ "${CI:-}" = "true" ] || [ ! -d "${ROOT}/web/node_modules/esbuild" ] || [ "${ROOT}/web/package-lock.json" -nt "${ROOT}/web/node_modules/.package-lock.json" ]; then
  npm ci --include=dev --prefix "${ROOT}/web"
fi
npm run build --prefix "${ROOT}/web"

CHROME_LOCK="${CHROME_LOCK_FILE:-/tmp/sqlite-wal-anatomist-chrome.lock}"
echo "==> Headless Chrome DOM + WASM live scenario, inspector, and 12-state CDP + axe-core tests"
flock "${CHROME_LOCK}" node "${ROOT}/tools/test_wasm_dom.mjs" "${ROOT}/web/dist"
flock "${CHROME_LOCK}" node "${ROOT}/tools/test_inspector_scenarios.mjs" "${ROOT}/web/dist"
flock "${CHROME_LOCK}" node "${ROOT}/tools/verify_ui_cdp.mjs" "${ROOT}/web/dist"

echo "==> Ensure & run pinned security scanners (gitleaks + cargo-audit + npm audit)"
"${ROOT}/scripts/install_toolchain.sh" security
gitleaks dir --redact --exit-code 1 --no-banner .
gitleaks git --redact --exit-code 1 --no-banner .
cargo-audit audit
npm audit --prefix "${ROOT}/web" --audit-level=high

echo "verify.sh: ALL CHECKS PASSED"
