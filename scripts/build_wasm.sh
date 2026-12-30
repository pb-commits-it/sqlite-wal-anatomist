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

if [ "${ANATOMIST_OFFLINE}" = "1" ]; then
  "${ROOT}/scripts/install_toolchain.sh" --offline wasm
else
  "${ROOT}/scripts/install_toolchain.sh" wasm
fi

CARGO_TC=""
if command -v rustup >/dev/null 2>&1 && rustup toolchain list | grep -q '^1\.85\.0'; then
  CARGO_TC="+1.85.0"
fi

export ANATOMIST_WASI_SDK="${ANATOMIST_WASI_SDK:-${ROOT}/.toolchain/wasi-sdk}"
BINARYEN_DIR="${ANATOMIST_BINARYEN_DIR:-${ROOT}/.toolchain/binaryen}"

CARGO_OFFLINE_ARGS=()
if [ "${ANATOMIST_OFFLINE}" = "1" ]; then
  CARGO_OFFLINE_ARGS=(--offline)
fi

echo "==> Building wal-anatomist-wasm for wasm32-wasip1 (${CARGO_TC:-default}, offline=${ANATOMIST_OFFLINE})"
cargo ${CARGO_TC} build \
  -p wal-anatomist-wasm \
  --target wasm32-wasip1 \
  --release \
  --locked \
  "${CARGO_OFFLINE_ARGS[@]}"

RAW_WASM="${CARGO_TARGET_DIR:-${ROOT}/target}/wasm32-wasip1/release/wal_anatomist_wasm.wasm"
mkdir -p "${ROOT}/dist"
OUT_WASM="${ROOT}/dist/wal_anatomist.wasm"

echo "==> Optimizing WASM with wasm-opt -Oz"
"${BINARYEN_DIR}/bin/wasm-opt" \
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
