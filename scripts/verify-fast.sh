#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD_BIN="${BLOOD_BIN:-$(command -v blood 2>/dev/null || echo "${HOME}/.blood/bin/blood")}"

echo "==> [verify-fast] Blood tests + check + lint"
(
  cd "${ROOT_DIR}/blood-core"
  "${BLOOD_BIN}" test
  "${BLOOD_BIN}" --json check >/dev/null
  "${BLOOD_BIN}" lint --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (r.count !== 0) { console.error(r); process.exit(1); } console.log("blood lint: 0 findings");'
)
echo "==> [verify-fast] Building WASM"
"${ROOT_DIR}/scripts/build-wasm.sh"
echo "verify-fast: PASS"
