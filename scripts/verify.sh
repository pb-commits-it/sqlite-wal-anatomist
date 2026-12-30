#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

OFFLINE="${ANATOMIST_OFFLINE:-0}"
for arg in "$@"; do
  case "${arg}" in
    --offline)
      OFFLINE="1"
      ;;
    *)
      echo "usage: $0 [--offline]" >&2
      exit 2
      ;;
  esac
done
export ANATOMIST_OFFLINE="${OFFLINE}"

export PATH="${ROOT}/.toolchain/bin:${HOME}/.cargo/bin:${PATH}"

CARGO_TC=""
if command -v rustup >/dev/null 2>&1 && rustup toolchain list | grep -q '^1\.85\.0'; then
  CARGO_TC="+1.85.0"
fi

CARGO_OFFLINE_ARGS=()
if [ "${ANATOMIST_OFFLINE}" = "1" ]; then
  CARGO_OFFLINE_ARGS=(--offline)
fi

SQLITE_DIR="${ANATOMIST_SQLITE_DIR:-${ROOT}/.toolchain/sqlite3}"

echo "==> Ensure & strictly verify pinned SQLite 3.49.2 amalgamation SHA-256 (offline=${ANATOMIST_OFFLINE})"
if [ "${ANATOMIST_OFFLINE}" = "1" ]; then
  "${ROOT}/scripts/install_toolchain.sh" --offline sqlite
else
  "${ROOT}/scripts/install_toolchain.sh" sqlite
fi
(cd "${SQLITE_DIR}" && sha256sum --strict -c "${ROOT}/csrc/SQLITE_SHA256.txt")

echo "==> Rust format check (${CARGO_TC:-default})"
cargo ${CARGO_TC} fmt --all -- --check

echo "==> Rust clippy (${CARGO_TC:-default})"
cargo ${CARGO_TC} clippy --workspace --all-targets --locked "${CARGO_OFFLINE_ARGS[@]}" -- -D warnings

echo "==> Rust native workspace tests (${CARGO_TC:-default})"
cargo ${CARGO_TC} test --workspace --locked "${CARGO_OFFLINE_ARGS[@]}"

echo "==> Build standalone WASM bundle (<1.1 MB)"
if [ "${ANATOMIST_OFFLINE}" = "1" ]; then
  "${ROOT}/scripts/build_wasm.sh" --offline
else
  "${ROOT}/scripts/build_wasm.sh"
fi

echo "==> Headless Node.js WASM recovery, multi-reader, fault-diff, checkpoint & 4+4 MiB tests"
node "${ROOT}/tools/test_wasm_headless.mjs" "${ROOT}/dist/wal_anatomist.wasm"

echo "==> Build offline static web bundle (TypeScript + esbuild + embedded WASM)"
NODE_MODS_OK=0
if [ "${CI:-}" != "true" ] && node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const root = process.argv[1];
  const lock = JSON.parse(fs.readFileSync(path.join(root, "web/package-lock.json"), "utf8"));
  for (const pkg of ["esbuild", "typescript", "axe-core"]) {
    const p = path.join(root, "web/node_modules", pkg, "package.json");
    if (!fs.existsSync(p)) process.exit(1);
    const installed = JSON.parse(fs.readFileSync(p, "utf8")).version;
    const expected = lock.packages?.["node_modules/" + pkg]?.version;
    if (!expected || installed !== expected) process.exit(1);
  }
' "${ROOT}" >/dev/null 2>&1; then
  NODE_MODS_OK=1
fi

if [ "${NODE_MODS_OK}" = "0" ]; then
  if [ "${ANATOMIST_OFFLINE}" = "1" ]; then
    echo "==> web/node_modules missing or out of sync; attempting offline npm ci from local cache"
    npm ci --offline --include=dev --prefix "${ROOT}/web"
  else
    npm ci --include=dev --prefix "${ROOT}/web"
  fi
fi
npm run build --prefix "${ROOT}/web"

echo "==> Verify font provenance, OFL notices, SVG XML metadata, offline scripts, and README parity"
node "${ROOT}/tools/test_assets_and_docs.mjs"

CHROME_LOCK="${CHROME_LOCK_FILE:-/tmp/sqlite-wal-anatomist-chrome.lock}"
echo "==> Headless Chrome DOM + WASM live scenarios, inspector, and 48-tab + 12-scenario CDP + axe-core tests"
flock "${CHROME_LOCK}" node "${ROOT}/tools/test_wasm_dom.mjs" "${ROOT}/web/dist"
flock "${CHROME_LOCK}" node "${ROOT}/tools/test_inspector_scenarios.mjs" "${ROOT}/web/dist"
flock "${CHROME_LOCK}" node "${ROOT}/tools/verify_ui_cdp.mjs" "${ROOT}/web/dist"

echo "verify.sh: ALL CHECKS PASSED"
