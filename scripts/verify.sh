#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD_BIN="${BLOOD_BIN:-$(command -v blood 2>/dev/null || echo "${HOME}/.blood/bin/blood")}"

echo "==> [1/5] Blood tests (pkg/verify model checking, mutants, properties, @budget, SimDisk)"
(cd "${ROOT_DIR}/blood-core" && "${BLOOD_BIN}" test)

echo "==> [2/5] Blood check + lint + native kernel binary"
(
  cd "${ROOT_DIR}/blood-core"
  "${BLOOD_BIN}" --json check | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (!r.ok || r.diagnostics.length !== 0) { console.error(r); process.exit(1); } console.log("blood check: ok (0 diagnostics)");'
  "${BLOOD_BIN}" lint --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (r.count !== 0) { console.error(r); process.exit(1); } console.log("blood lint: 0 findings");'
  "${BLOOD_BIN}" build -o compound-kernel
  ./compound-kernel
)

echo "==> [3/5] Blood WASM build"
"${ROOT_DIR}/scripts/build-wasm.sh"

echo "==> [4/5] Cloudflare workerd end-to-end integration tests"
node "${ROOT_DIR}/tests/worker.e2e.test.mjs"

echo "==> [5/5] Unhobbling harness audit"
if command -v compound >/dev/null 2>&1; then
  compound audit "${ROOT_DIR}" --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log("compound audit score:", r.score + "/100, findings:", r.findingsCount); if (r.score < 100 || r.findingsCount > 0) process.exit(1);'
fi

echo "verify: ALL CHECKS PASSED"
