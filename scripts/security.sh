#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

export PATH="${ROOT}/.toolchain/bin:${HOME}/.cargo/bin:${PATH}"

echo "==> Ensure pinned security scanners (gitleaks + cargo-audit)"
"${ROOT}/scripts/install_toolchain.sh" security

echo "==> Secret scan (gitleaks dir + git)"
gitleaks dir --redact --exit-code 1 --no-banner .
gitleaks git --redact --exit-code 1 --no-banner .

echo "==> RustSec dependency audit (cargo-audit)"
cargo-audit audit

echo "==> Web dependency audit (npm audit)"
npm audit --prefix "${ROOT}/web" --audit-level=high

echo "security.sh: ALL CHECKS PASSED"
