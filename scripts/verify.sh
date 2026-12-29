#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD_BIN="${BLOOD_BIN:-$(command -v blood 2>/dev/null || echo "${HOME}/.blood/bin/blood")}"

echo "==> [1/10] Blood workspace tests (blood-core + runtime/blood: pkg/verify, mutants, properties, @budget, SimDisk)"
(cd "${ROOT_DIR}" && "${BLOOD_BIN}" test)

echo "==> [2/10] Blood workspace check + lint + native kernel binary"
(
  cd "${ROOT_DIR}"
  "${BLOOD_BIN}" --json check | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (!r.ok || r.diagnostics.length !== 0) { console.error(r); process.exit(1); } console.log("workspace blood check: ok (0 diagnostics)");'
  "${BLOOD_BIN}" lint --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (r.count !== 0) { console.error(r); process.exit(1); } console.log("workspace blood lint: 0 findings");'
  cd "${ROOT_DIR}/blood-core"
  "${BLOOD_BIN}" build -o compound-kernel
  ./compound-kernel
)

echo "==> [3/10] Single-BloodSpec anti-drift gate (zero TS or Blood duplication)"
node -e '
const fs = require("fs");
const root = process.argv[1];
const codegenWorker = fs.readFileSync(root + "/cli/codegen-worker.mjs", "utf8");
if (/class Drippy(Service|Shard|State|Room)DO\b/.test(codegenWorker)) {
  console.error("ANTI-DRIFT FAIL: duplicated DO class found in cli/codegen-worker.mjs");
  process.exit(1);
}
const codegenBlood = fs.readFileSync(root + "/cli/codegen-blood.mjs", "utf8");
if (/function generateRuntimeBlood\b/.test(codegenBlood)) {
  console.error("ANTI-DRIFT FAIL: inline generateRuntimeBlood found in cli/codegen-blood.mjs");
  process.exit(1);
}
for (const dup of ["auth.ts", "docs-ui.ts", "shard-do.ts", "cf-state.ts", "cf-pubsub.ts", "mutations-router.ts", "wasm-bridge.ts"]) {
  if (fs.existsSync(root + "/worker/src/" + dup)) {
    console.error("ANTI-DRIFT FAIL: duplicate module remains in worker/src/" + dup);
    process.exit(1);
  }
}
for (const bdup of ["mutation.blood", "do_policy.blood", "capability_abi.blood"]) {
  if (fs.existsSync(root + "/blood-core/" + bdup)) {
    console.error("ANTI-DRIFT FAIL: duplicate Blood module remains in blood-core/" + bdup);
    process.exit(1);
  }
}
const pkgBlood = fs.readFileSync(root + "/blood-core/package.blood", "utf8");
if (!pkgBlood.includes("drippy_runtime") || !pkgBlood.includes("../runtime/blood")) {
  console.error("ANTI-DRIFT FAIL: blood-core/package.blood must depend on ../runtime/blood");
  process.exit(1);
}
console.log("anti-drift: ok (zero duplicated DOs, zero inline runtime templates, zero worker/src or blood-core duplicates)");
' "${ROOT_DIR}"

echo "==> [4/10] Strict Host TypeScript typecheck (runtime/worker/ + worker/src/)"
TSC_BIN="${TSC_BIN:-$(command -v tsc 2>/dev/null || find /Users/james/.local/share/mise -name tsc 2>/dev/null | head -n 1 || true)}"
CF_TYPES_PARENT="$(find /Users/james/.local/share/mise -type d -path '*/node_modules/@cloudflare/workers-types' 2>/dev/null | head -n 1 | xargs -r dirname | xargs -r dirname || true)"
if [ -n "${TSC_BIN}" ] && [ -n "${CF_TYPES_PARENT}" ]; then
  "${TSC_BIN}" -p "${ROOT_DIR}/tsconfig.json" --typeRoots "${CF_TYPES_PARENT}" --types @cloudflare/workers-types
  echo "strict tsc --noEmit: ok (0 errors)"
else
  echo "WARNING: tsc or @cloudflare/workers-types not found on PATH; skipping strict typecheck" >&2
fi

echo "==> [5/10] Blood WASM build + Wrangler bundle dry-run"
"${ROOT_DIR}/scripts/build-wasm.sh"
DRY_OUT="$(mktemp -d)"
trap 'rm -rf "${DRY_OUT}"' EXIT
BUNDLE_LOG="$(npx wrangler deploy -c "${ROOT_DIR}/wrangler.toml" --dry-run --outdir "${DRY_OUT}" 2>&1)"
echo "${BUNDLE_LOG}" | grep -E "duplicate|ERROR|▲ \[WARNING\]" && { echo "wrangler bundle warnings/errors detected!"; echo "${BUNDLE_LOG}"; exit 1; } || true
echo "wrangler bundle dry-run: ok"

echo "==> [6/10] Cloudflare workerd E2E tests (core worker + hosted AI site)"
node "${ROOT_DIR}/tests/worker.e2e.test.mjs"

echo "==> [7/10] Verified Mutation Engine & Sharded SQLite DO E2E tests"
node "${ROOT_DIR}/tests/mutations.e2e.test.mjs"

echo "==> [8/10] BloodSpec CLI E2E tests"
node "${ROOT_DIR}/tests/cli.e2e.test.mjs"

echo "==> [9/10] Fabric (cf.State/cf.PubSub/diff/upcast), standalone install, auto-E2E & host chaos tests"
node "${ROOT_DIR}/tests/fabric.e2e.test.mjs"

echo "==> [10/10] Unhobbling harness audit"
if command -v compound >/dev/null 2>&1; then
  compound audit "${ROOT_DIR}" --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log("compound audit score:", r.score + "/100, findings:", r.findingsCount); if (r.score < 100 || r.findingsCount > 0) process.exit(1);'
fi

echo "verify: ALL CHECKS PASSED"
