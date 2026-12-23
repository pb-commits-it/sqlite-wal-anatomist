#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TC="${ROOT}/.toolchain"
BIN_DIR="${TC}/bin"
mkdir -p "${BIN_DIR}"

MODE="${1:-security}"

download_verified() {
  local url="$1"
  local expected_sha="$2"
  local dest="$3"
  curl -fsSL --retry 3 --retry-delay 2 -o "${dest}" "${url}"
  printf '%s  %s\n' "${expected_sha}" "${dest}" | sha256sum -c - >/dev/null
}

install_gitleaks() {
  if [ -x "${BIN_DIR}/gitleaks" ]; then return 0; fi
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN
  download_verified \
    "https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz" \
    "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb" \
    "${tmp}/gitleaks.tar.gz"
  local member
  member="$(tar -tzf "${tmp}/gitleaks.tar.gz" | grep -E '(^|/)gitleaks$' | head -n 1)"
  tar -xzf "${tmp}/gitleaks.tar.gz" -O "${member}" > "${BIN_DIR}/gitleaks"
  chmod +x "${BIN_DIR}/gitleaks"
}

install_cargo_audit() {
  if [ -x "${BIN_DIR}/cargo-audit" ]; then return 0; fi
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN
  download_verified \
    "https://github.com/rustsec/rustsec/releases/download/cargo-audit%2Fv0.23.0/cargo-audit-x86_64-unknown-linux-musl-v0.23.0.tgz" \
    "4f01c74ed84b2dffd0b1d37012a62cdf2a92c96e25bdf8eec7fcc0d4d3eb7811" \
    "${tmp}/cargo-audit.tgz"
  local member
  member="$(tar -tzf "${tmp}/cargo-audit.tgz" | grep -E '(^|/)cargo-audit$' | head -n 1)"
  tar -xzf "${tmp}/cargo-audit.tgz" -O "${member}" > "${BIN_DIR}/cargo-audit"
  chmod +x "${BIN_DIR}/cargo-audit"
}

install_wasi_sdk() {
  if [ -x "${TC}/wasi-sdk/bin/clang" ]; then return 0; fi
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN
  download_verified \
    "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-25/wasi-sdk-25.0-x86_64-linux.tar.gz" \
    "52640dde13599bf127a95499e61d6d640256119456d1af8897ab6725bcf3d89c" \
    "${tmp}/wasi-sdk.tar.gz"
  mkdir -p "${TC}/wasi-sdk"
  tar -xzf "${tmp}/wasi-sdk.tar.gz" -C "${TC}/wasi-sdk" --strip-components=1
}

install_binaryen() {
  if [ -x "${TC}/binaryen/bin/wasm-opt" ]; then return 0; fi
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN
  download_verified \
    "https://github.com/WebAssembly/binaryen/releases/download/version_123/binaryen-version_123-x86_64-linux.tar.gz" \
    "e959f2170af4c20c552e9de3a0253704d6a9d2766e8fdb88e4d6ac4bae9388fe" \
    "${tmp}/binaryen.tar.gz"
  mkdir -p "${TC}/binaryen"
  tar -xzf "${tmp}/binaryen.tar.gz" -C "${TC}/binaryen" --strip-components=1
}

install_sqlite() {
  local sq_dir="${TC}/sqlite3"
  mkdir -p "${sq_dir}"
  if [ -f "${sq_dir}/sqlite3.c" ] && [ -f "${sq_dir}/sqlite3.h" ]; then
    (cd "${sq_dir}" && sha256sum -c "${ROOT}/csrc/SQLITE_SHA256.txt" >/dev/null)
    return 0
  fi
  local tmp
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN
  download_verified \
    "https://www.sqlite.org/2025/sqlite-amalgamation-3490200.zip" \
    "921fc725517a694df7df38a2a3dfede6684024b5788d9de464187c612afb5918" \
    "${tmp}/sqlite-amalgamation.zip"
  python3 - "${tmp}/sqlite-amalgamation.zip" "${sq_dir}" <<'PY'
import pathlib, sys, zipfile
zf_path, out_dir = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
with zipfile.ZipFile(zf_path) as zf:
    for name in zf.namelist():
        base = pathlib.Path(name).name
        if base in ("sqlite3.c", "sqlite3.h"):
            (out_dir / base).write_bytes(zf.read(name))
PY
  (cd "${sq_dir}" && sha256sum -c "${ROOT}/csrc/SQLITE_SHA256.txt")
}

case "${MODE}" in
  security)
    install_gitleaks
    install_cargo_audit
    ;;
  sqlite)
    install_sqlite
    ;;
  wasm)
    install_sqlite
    install_wasi_sdk
    install_binaryen
    ;;
  all)
    install_gitleaks
    install_cargo_audit
    install_sqlite
    install_wasi_sdk
    install_binaryen
    ;;
  *)
    echo "usage: $0 [security|sqlite|wasm|all]" >&2
    exit 2
    ;;
esac
