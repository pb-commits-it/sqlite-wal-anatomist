#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TC="${ROOT}/.toolchain"
BIN_DIR="${TC}/bin"
mkdir -p "${BIN_DIR}"

OFFLINE="${ANATOMIST_OFFLINE:-0}"
MODE="security"
MODE_SET=0
for arg in "$@"; do
  case "${arg}" in
    --offline)
      OFFLINE="1"
      ;;
    security|sqlite|wasm|all)
      MODE="${arg}"
      MODE_SET=1
      ;;
    *)
      echo "usage: $0 [--offline] [security|sqlite|wasm|all]" >&2
      exit 2
      ;;
  esac
done
export ANATOMIST_OFFLINE="${OFFLINE}"
if [ "${MODE_SET}" = "0" ]; then
  MODE="security"
fi

SQLITE_DIR="${ANATOMIST_SQLITE_DIR:-${TC}/sqlite3}"
WASI_SDK_DIR="${ANATOMIST_WASI_SDK:-${TC}/wasi-sdk}"
BINARYEN_DIR="${ANATOMIST_BINARYEN_DIR:-${TC}/binaryen}"

GITLEAKS_SHA="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"
GITLEAKS_BIN_SHA="88f91962aa2f93ac6ab281d553b9e125f5197bbbce38f9f2437f7299c32e5509"
CARGO_AUDIT_SHA="4f01c74ed84b2dffd0b1d37012a62cdf2a92c96e25bdf8eec7fcc0d4d3eb7811"
CARGO_AUDIT_BIN_SHA="ae133cc7bdfc6d61d1f9d000da3259423f1a232e6275e9ade45b4b4c67207b64"
WASI_SDK_SHA="52640dde13599bf127a95499e61d6d640256119456d1af8897ab6725bcf3d89c"
WASI_CLANG_SHA="30526c225dad03d986faf9051d1c24883b62682c6e7581f3efbf218adb92267e"
BINARYEN_SHA="e959f2170af4c20c552e9de3a0253704d6a9d2766e8fdb88e4d6ac4bae9388fe"
WASM_OPT_SHA="d66c6724c07334155720eb2def29c434dcaaf741ce859b4f7f389e22674f9c4a"
SQLITE_ZIP_SHA="921fc725517a694df7df38a2a3dfede6684024b5788d9de464187c612afb5918"

CLEANUP_DIRS=()
MK_TMP=""
cleanup() {
  for d in "${CLEANUP_DIRS[@]:-}"; do
    if [ -n "${d}" ] && [ -d "${d}" ]; then
      rm -rf "${d}"
    fi
  done
}
trap cleanup EXIT

make_tmp() {
  MK_TMP="$(mktemp -d)"
  CLEANUP_DIRS+=("${MK_TMP}")
}

fail_offline_missing() {
  local label="$1"
  local expected_path="$2"
  local seed_mode="$3"
  echo "ERROR: offline mode (ANATOMIST_OFFLINE=1): missing or SHA-256-mismatched ${label} at ${expected_path}." >&2
  echo "Pre-seed locally before running offline: ./scripts/install_toolchain.sh ${seed_mode}" >&2
  exit 1
}

download_verified() {
  local url="$1"
  local expected_sha="$2"
  local dest="$3"
  if [ "${ANATOMIST_OFFLINE:-0}" = "1" ]; then
    echo "ERROR: offline mode forbids network fetch (${url}); pre-seed ${dest}" >&2
    exit 1
  fi
  curl -fsSL --retry 3 --retry-delay 2 -o "${dest}" "${url}"
  printf '%s  %s\n' "${expected_sha}" "${dest}" | sha256sum --strict -c - >/dev/null
}

bin_hash_matches() {
  local path="$1"
  local expected_sha="$2"
  if [ -x "${path}" ] && printf '%s  %s\n' "${expected_sha}" "${path}" | sha256sum --strict -c - >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

stamp_matches() {
  local stamp="$1"
  local expected="$2"
  if [ -f "${stamp}" ] && [ "$(cat "${stamp}")" = "${expected}" ]; then
    return 0
  fi
  return 1
}

install_gitleaks() {
  local bin="${BIN_DIR}/gitleaks"
  if bin_hash_matches "${bin}" "${GITLEAKS_BIN_SHA}"; then
    return 0
  fi
  if [ "${ANATOMIST_OFFLINE:-0}" = "1" ]; then
    fail_offline_missing "gitleaks v8.30.1" "${bin}" "security"
  fi
  make_tmp
  local tmp="${MK_TMP}"
  download_verified \
    "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz" \
    "${GITLEAKS_SHA}" "${tmp}/gitleaks.tar.gz"
  local member
  member="$(tar -tzf "${tmp}/gitleaks.tar.gz" | grep -E '(^|/)gitleaks$' | head -n 1)"
  tar -xzf "${tmp}/gitleaks.tar.gz" -O "${member}" > "${tmp}/gitleaks"
  chmod +x "${tmp}/gitleaks"
  bin_hash_matches "${tmp}/gitleaks" "${GITLEAKS_BIN_SHA}"
  mv -f "${tmp}/gitleaks" "${bin}"
}

install_cargo_audit() {
  local bin="${BIN_DIR}/cargo-audit"
  if bin_hash_matches "${bin}" "${CARGO_AUDIT_BIN_SHA}"; then
    return 0
  fi
  if [ "${ANATOMIST_OFFLINE:-0}" = "1" ]; then
    fail_offline_missing "cargo-audit v0.23.0" "${bin}" "security"
  fi
  make_tmp
  local tmp="${MK_TMP}"
  download_verified \
    "https://github.com/rustsec/rustsec/releases/download/cargo-audit%2Fv0.23.0/cargo-audit-x86_64-unknown-linux-musl-v0.23.0.tgz" \
    "${CARGO_AUDIT_SHA}" "${tmp}/cargo-audit.tgz"
  local member
  member="$(tar -tzf "${tmp}/cargo-audit.tgz" | grep -E '(^|/)cargo-audit$' | head -n 1)"
  tar -xzf "${tmp}/cargo-audit.tgz" -O "${member}" > "${tmp}/cargo-audit"
  chmod +x "${tmp}/cargo-audit"
  bin_hash_matches "${tmp}/cargo-audit" "${CARGO_AUDIT_BIN_SHA}"
  mv -f "${tmp}/cargo-audit" "${bin}"
}

install_wasi_sdk() {
  local stamp="${WASI_SDK_DIR}/.archive.sha256"
  if bin_hash_matches "${WASI_SDK_DIR}/bin/clang" "${WASI_CLANG_SHA}"; then
    if [ "${WASI_SDK_DIR}" != "${TC}/wasi-sdk" ] || stamp_matches "${stamp}" "${WASI_SDK_SHA}"; then
      return 0
    fi
  fi
  if [ "${ANATOMIST_OFFLINE:-0}" = "1" ]; then
    fail_offline_missing "wasi-sdk-25.0" "${WASI_SDK_DIR}/bin/clang" "wasm"
  fi
  make_tmp
  local tmp="${MK_TMP}"
  download_verified \
    "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-25/wasi-sdk-25.0-x86_64-linux.tar.gz" \
    "${WASI_SDK_SHA}" "${tmp}/wasi-sdk.tar.gz"
  mkdir -p "${tmp}/extracted"
  tar -xzf "${tmp}/wasi-sdk.tar.gz" -C "${tmp}/extracted" --strip-components=1
  bin_hash_matches "${tmp}/extracted/bin/clang" "${WASI_CLANG_SHA}"
  rm -rf "${WASI_SDK_DIR}"
  mv "${tmp}/extracted" "${WASI_SDK_DIR}"
  printf '%s\n' "${WASI_SDK_SHA}" > "${stamp}"
}

install_binaryen() {
  local stamp="${BINARYEN_DIR}/.archive.sha256"
  if bin_hash_matches "${BINARYEN_DIR}/bin/wasm-opt" "${WASM_OPT_SHA}"; then
    if [ "${BINARYEN_DIR}" != "${TC}/binaryen" ] || stamp_matches "${stamp}" "${BINARYEN_SHA}"; then
      return 0
    fi
  fi
  if [ "${ANATOMIST_OFFLINE:-0}" = "1" ]; then
    fail_offline_missing "binaryen version_123 (wasm-opt)" "${BINARYEN_DIR}/bin/wasm-opt" "wasm"
  fi
  make_tmp
  local tmp="${MK_TMP}"
  download_verified \
    "https://github.com/WebAssembly/binaryen/releases/download/version_123/binaryen-version_123-x86_64-linux.tar.gz" \
    "${BINARYEN_SHA}" "${tmp}/binaryen.tar.gz"
  mkdir -p "${tmp}/extracted"
  tar -xzf "${tmp}/binaryen.tar.gz" -C "${tmp}/extracted" --strip-components=1
  bin_hash_matches "${tmp}/extracted/bin/wasm-opt" "${WASM_OPT_SHA}"
  rm -rf "${BINARYEN_DIR}"
  mv "${tmp}/extracted" "${BINARYEN_DIR}"
  printf '%s\n' "${BINARYEN_SHA}" > "${stamp}"
}

install_sqlite() {
  mkdir -p "${SQLITE_DIR}"
  if [ -f "${SQLITE_DIR}/sqlite3.c" ] && [ -f "${SQLITE_DIR}/sqlite3.h" ] &&
     (cd "${SQLITE_DIR}" && sha256sum --strict -c "${ROOT}/csrc/SQLITE_SHA256.txt" >/dev/null 2>&1); then
    return 0
  fi
  if [ "${ANATOMIST_OFFLINE:-0}" = "1" ]; then
    fail_offline_missing "SQLite 3.49.2 amalgamation" "${SQLITE_DIR}/sqlite3.c" "sqlite"
  fi
  make_tmp
  local tmp="${MK_TMP}"
  download_verified \
    "https://www.sqlite.org/2025/sqlite-amalgamation-3490200.zip" \
    "${SQLITE_ZIP_SHA}" "${tmp}/sqlite-amalgamation.zip"
  python3 - "${tmp}/sqlite-amalgamation.zip" "${tmp}/sq" <<'PY'
import pathlib, sys, zipfile
zf_path, out_dir = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
out_dir.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(zf_path) as zf:
    for name in zf.namelist():
        base = pathlib.Path(name).name
        if base in ("sqlite3.c", "sqlite3.h"):
            (out_dir / base).write_bytes(zf.read(name))
PY
  (cd "${tmp}/sq" && sha256sum --strict -c "${ROOT}/csrc/SQLITE_SHA256.txt")
  mv -f "${tmp}/sq/sqlite3.c" "${SQLITE_DIR}/sqlite3.c"
  mv -f "${tmp}/sq/sqlite3.h" "${SQLITE_DIR}/sqlite3.h"
}

case "${MODE}" in
  security) install_gitleaks; install_cargo_audit ;;
  sqlite)   install_sqlite ;;
  wasm)     install_sqlite; install_wasi_sdk; install_binaryen ;;
  all)      install_gitleaks; install_cargo_audit; install_sqlite; install_wasi_sdk; install_binaryen ;;
  *)        echo "usage: $0 [--offline] [security|sqlite|wasm|all]" >&2; exit 2 ;;
esac
