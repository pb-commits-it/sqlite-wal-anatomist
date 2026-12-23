#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TC="${ROOT}/.toolchain"
BIN_DIR="${TC}/bin"
mkdir -p "${BIN_DIR}"

MODE="${1:-security}"

GITLEAKS_SHA="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"
CARGO_AUDIT_SHA="4f01c74ed84b2dffd0b1d37012a62cdf2a92c96e25bdf8eec7fcc0d4d3eb7811"
WASI_SDK_SHA="52640dde13599bf127a95499e61d6d640256119456d1af8897ab6725bcf3d89c"
BINARYEN_SHA="e959f2170af4c20c552e9de3a0253704d6a9d2766e8fdb88e4d6ac4bae9388fe"
SQLITE_ZIP_SHA="921fc725517a694df7df38a2a3dfede6684024b5788d9de464187c612afb5918"

download_verified() {
  local url="$1"
  local expected_sha="$2"
  local dest="$3"
  curl -fsSL --retry 3 --retry-delay 2 -o "${dest}" "${url}"
  printf '%s  %s\n' "${expected_sha}" "${dest}" | sha256sum --strict -c - >/dev/null
}

stamp_matches() {
  local stamp="$1"
  local expected="$2"
  [ -f "${stamp}" ] && [ "$(cat "${stamp}")" = "${expected}" ]
}

install_gitleaks() {
  local bin="${BIN_DIR}/gitleaks"
  local stamp="${BIN_DIR}/.gitleaks.sha256"
  if [ -x "${bin}" ] && stamp_matches "${stamp}" "${GITLEAKS_SHA}"; then
    return 0
  fi
  local tmp
  tmp="$(mktemp -d)"
  download_verified \
    "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz" \
    "${GITLEAKS_SHA}" "${tmp}/gitleaks.tar.gz"
  local member
  member="$(tar -tzf "${tmp}/gitleaks.tar.gz" | grep -E '(^|/)gitleaks$' | head -n 1)"
  tar -xzf "${tmp}/gitleaks.tar.gz" -O "${member}" > "${bin}"
  chmod +x "${bin}"
  printf '%s\n' "${GITLEAKS_SHA}" > "${stamp}"
  rm -rf "${tmp}"
}

install_cargo_audit() {
  local bin="${BIN_DIR}/cargo-audit"
  local stamp="${BIN_DIR}/.cargo-audit.sha256"
  if [ -x "${bin}" ] && stamp_matches "${stamp}" "${CARGO_AUDIT_SHA}"; then
    return 0
  fi
  local tmp
  tmp="$(mktemp -d)"
  download_verified \
    "https://github.com/rustsec/rustsec/releases/download/cargo-audit%2Fv0.23.0/cargo-audit-x86_64-unknown-linux-musl-v0.23.0.tgz" \
    "${CARGO_AUDIT_SHA}" "${tmp}/cargo-audit.tgz"
  local member
  member="$(tar -tzf "${tmp}/cargo-audit.tgz" | grep -E '(^|/)cargo-audit$' | head -n 1)"
  tar -xzf "${tmp}/cargo-audit.tgz" -O "${member}" > "${bin}"
  chmod +x "${bin}"
  printf '%s\n' "${CARGO_AUDIT_SHA}" > "${stamp}"
  rm -rf "${tmp}"
}

install_wasi_sdk() {
  local stamp="${TC}/wasi-sdk/.archive.sha256"
  if [ -x "${TC}/wasi-sdk/bin/clang" ] && stamp_matches "${stamp}" "${WASI_SDK_SHA}"; then
    return 0
  fi
  local tmp
  tmp="$(mktemp -d)"
  download_verified \
    "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-25/wasi-sdk-25.0-x86_64-linux.tar.gz" \
    "${WASI_SDK_SHA}" "${tmp}/wasi-sdk.tar.gz"
  rm -rf "${TC}/wasi-sdk"
  mkdir -p "${TC}/wasi-sdk"
  tar -xzf "${tmp}/wasi-sdk.tar.gz" -C "${TC}/wasi-sdk" --strip-components=1
  printf '%s\n' "${WASI_SDK_SHA}" > "${stamp}"
  rm -rf "${tmp}"
}

install_binaryen() {
  local stamp="${TC}/binaryen/.archive.sha256"
  if [ -x "${TC}/binaryen/bin/wasm-opt" ] && stamp_matches "${stamp}" "${BINARYEN_SHA}"; then
    return 0
  fi
  local tmp
  tmp="$(mktemp -d)"
  download_verified \
    "https://github.com/WebAssembly/binaryen/releases/download/version_123/binaryen-version_123-x86_64-linux.tar.gz" \
    "${BINARYEN_SHA}" "${tmp}/binaryen.tar.gz"
  rm -rf "${TC}/binaryen"
  mkdir -p "${TC}/binaryen"
  tar -xzf "${tmp}/binaryen.tar.gz" -C "${TC}/binaryen" --strip-components=1
  printf '%s\n' "${BINARYEN_SHA}" > "${stamp}"
  rm -rf "${tmp}"
}

install_sqlite() {
  local sq_dir="${TC}/sqlite3"
  mkdir -p "${sq_dir}"
  if [ -f "${sq_dir}/sqlite3.c" ] && [ -f "${sq_dir}/sqlite3.h" ] &&
     (cd "${sq_dir}" && sha256sum --strict -c "${ROOT}/csrc/SQLITE_SHA256.txt" >/dev/null 2>&1); then
    return 0
  fi
  local tmp
  tmp="$(mktemp -d)"
  download_verified \
    "https://www.sqlite.org/2025/sqlite-amalgamation-3490200.zip" \
    "${SQLITE_ZIP_SHA}" "${tmp}/sqlite-amalgamation.zip"
  python3 - "${tmp}/sqlite-amalgamation.zip" "${sq_dir}" <<'PY'
import pathlib, sys, zipfile
zf_path, out_dir = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
with zipfile.ZipFile(zf_path) as zf:
    for name in zf.namelist():
        base = pathlib.Path(name).name
        if base in ("sqlite3.c", "sqlite3.h"):
            (out_dir / base).write_bytes(zf.read(name))
PY
  rm -rf "${tmp}"
  (cd "${sq_dir}" && sha256sum --strict -c "${ROOT}/csrc/SQLITE_SHA256.txt")
}

case "${MODE}" in
  security) install_gitleaks; install_cargo_audit ;;
  sqlite)   install_sqlite ;;
  wasm)     install_sqlite; install_wasi_sdk; install_binaryen ;;
  all)      install_gitleaks; install_cargo_audit; install_sqlite; install_wasi_sdk; install_binaryen ;;
  *)        echo "usage: $0 [security|sqlite|wasm|all]" >&2; exit 2 ;;
esac
