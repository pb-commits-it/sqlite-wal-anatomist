#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

export PATH="${ROOT}/.toolchain/bin:${HOME}/.cargo/bin:${PATH}"

if [ ! -x "${ROOT}/.toolchain/wasi-sdk/bin/clang" ] || [ ! -x "${ROOT}/.toolchain/binaryen/bin/wasm-opt" ]; then
  "${ROOT}/scripts/install_toolchain.sh" wasm
fi

CARGO_TC=""
if command -v rustup >/dev/null 2>&1 && rustup toolchain list | grep -q '^1\.85\.0'; then
  CARGO_TC="+1.85.0"
fi

export ANATOMIST_WASI_SDK="${ROOT}/.toolchain/wasi-sdk"
export RUSTFLAGS="-C link-arg=--no-entry"

echo "==> Building wal-anatomist-wasm for wasm32-wasip1 (${CARGO_TC:-default})"
cargo ${CARGO_TC} build \
  -p wal-anatomist-wasm \
  --target wasm32-wasip1 \
  --release \
  --locked

RAW_WASM="${ROOT}/target/wasm32-wasip1/release/wal_anatomist_wasm.wasm"
mkdir -p "${ROOT}/dist"
OUT_WASM="${ROOT}/dist/wal_anatomist.wasm"

echo "==> Optimizing WASM with wasm-opt -Oz"
"${ROOT}/.toolchain/binaryen/bin/wasm-opt" \
  -Oz \
  --strip-debug \
  --strip-producers \
  --enable-bulk-memory \
  --enable-sign-ext \
  --enable-mutable-globals \
  "${RAW_WASM}" -o "${OUT_WASM}"

RAW_BYTES=$(wc -c < "${RAW_WASM}")
OPT_BYTES=$(wc -c < "${OUT_WASM}")
echo "==> WASM size: raw=${RAW_BYTES} B, optimized=${OPT_BYTES} B"

if [ "${OPT_BYTES}" -ge 1100000 ]; then
  echo "ERROR: ${OUT_WASM} (${OPT_BYTES} B) exceeds 1,100,000 B budget" >&2
  exit 1
fi
