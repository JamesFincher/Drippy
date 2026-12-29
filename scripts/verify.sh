#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD_BIN="${BLOOD_BIN:-$(command -v blood 2>/dev/null || echo "${HOME}/.blood/bin/blood")}"

echo "==> [1/9] Blood tests (blood-core: pkg/verify model checking, mutants, properties, @budget, SimDisk)"
(cd "${ROOT_DIR}/blood-core" && "${BLOOD_BIN}" test)

echo "==> [2/9] Blood check + lint + native kernel binary (blood-core)"
(
  cd "${ROOT_DIR}/blood-core"
  "${BLOOD_BIN}" --json check | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (!r.ok || r.diagnostics.length !== 0) { console.error(r); process.exit(1); } console.log("blood-core check: ok (0 diagnostics)");'
  "${BLOOD_BIN}" lint --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (r.count !== 0) { console.error(r); process.exit(1); } console.log("blood-core lint: 0 findings");'
  "${BLOOD_BIN}" build -o compound-kernel
  ./compound-kernel
)

echo "==> [3/9] Shared runtime/blood check + lint + tests"
(
  cd "${ROOT_DIR}/runtime/blood"
  "${BLOOD_BIN}" --json check | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (!r.ok || r.diagnostics.length !== 0) { console.error(r); process.exit(1); } console.log("runtime/blood check: ok (0 diagnostics)");'
  "${BLOOD_BIN}" lint --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (r.count !== 0) { console.error(r); process.exit(1); } console.log("runtime/blood lint: 0 findings");'
  "${BLOOD_BIN}" test
)

echo "==> [4/9] Single-BloodSpec anti-drift & Worker TypeScript bundle gate"
node -e '
const fs = require("fs");
const codegenWorker = fs.readFileSync(process.argv[1], "utf8");
if (/class Drippy(Service|Shard|State|Room)DO\b/.test(codegenWorker)) {
  console.error("ANTI-DRIFT FAIL: duplicated DO class found in cli/codegen-worker.mjs");
  process.exit(1);
}
const codegenBlood = fs.readFileSync(process.argv[2], "utf8");
if (/function generateRuntimeBlood\b/.test(codegenBlood)) {
  console.error("ANTI-DRIFT FAIL: inline generateRuntimeBlood found in cli/codegen-blood.mjs");
  process.exit(1);
}
for (const dup of ["auth.ts", "shard-do.ts", "cf-state.ts", "cf-pubsub.ts", "mutations-router.ts", "wasm-bridge.ts"]) {
  if (fs.existsSync(process.argv[3] + "/" + dup)) {
    console.error("ANTI-DRIFT FAIL: duplicate module remains in worker/src/" + dup);
    process.exit(1);
  }
}
console.log("anti-drift: ok (zero duplicated DOs, zero inline runtime templates, zero worker/src duplicates)");
' "${ROOT_DIR}/cli/codegen-worker.mjs" "${ROOT_DIR}/cli/codegen-blood.mjs" "${ROOT_DIR}/worker/src"

echo "==> [5/9] Blood WASM build"
"${ROOT_DIR}/scripts/build-wasm.sh"
DRY_OUT="$(mktemp -d)"
trap 'rm -rf "${DRY_OUT}"' EXIT
BUNDLE_LOG="$(npx wrangler deploy -c "${ROOT_DIR}/wrangler.toml" --dry-run --outdir "${DRY_OUT}" 2>&1)"
echo "${BUNDLE_LOG}" | grep -E "duplicate|ERROR|▲ \[WARNING\]" && { echo "wrangler bundle warnings/errors detected!"; echo "${BUNDLE_LOG}"; exit 1; } || true
echo "wrangler bundle dry-run: ok"

echo "==> [6/9] Cloudflare workerd E2E tests (core worker + hosted AI site)"
node "${ROOT_DIR}/tests/worker.e2e.test.mjs"

echo "==> [7/9] Verified Mutation Engine & Sharded SQLite DO E2E tests"
node "${ROOT_DIR}/tests/mutations.e2e.test.mjs"

echo "==> [8/9] BloodSpec CLI, standalone install.sh, fabric (cf.State/cf.PubSub/diff/upcast) & unification E2E tests"
node "${ROOT_DIR}/tests/cli.e2e.test.mjs"
node "${ROOT_DIR}/tests/fabric.e2e.test.mjs"

echo "==> [9/9] Unhobbling harness audit"
if command -v compound >/dev/null 2>&1; then
  compound audit "${ROOT_DIR}" --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log("compound audit score:", r.score + "/100, findings:", r.findingsCount); if (r.score < 100 || r.findingsCount > 0) process.exit(1);'
fi

echo "verify: ALL CHECKS PASSED"
