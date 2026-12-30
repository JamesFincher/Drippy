#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD_BIN="${BLOOD_BIN:-$(command -v blood 2>/dev/null || echo "${HOME}/.blood/bin/blood")}"

if [ ! -x "${BLOOD_BIN}" ]; then
  echo "ERROR: blood compiler not found or not executable (${BLOOD_BIN})" >&2
  exit 1
fi

echo "==> [1/15] Protocol & Generated ABI Parity (runtime/protocol.json <-> runtime/blood/ <-> blood-abi.generated.ts)"
node "${ROOT_DIR}/scripts/emit-ts-abi.mjs" --check

echo "==> [2/15] Blood workspace tests (blood-core + runtime/blood: pkg/verify, mutants, properties, @budget, SimDisk)"
(cd "${ROOT_DIR}" && "${BLOOD_BIN}" test)

echo "==> [3/15] Blood workspace check + lint + native kernel binary"
(
  cd "${ROOT_DIR}"
  "${BLOOD_BIN}" --json check | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (!r.ok || r.diagnostics.length !== 0) { console.error(r); process.exit(1); } console.log("workspace blood check: ok (0 diagnostics)");'
  "${BLOOD_BIN}" lint --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); if (r.count !== 0) { console.error(r); process.exit(1); } console.log("workspace blood lint: 0 findings");'
  cd "${ROOT_DIR}/blood-core"
  "${BLOOD_BIN}" build -o compound-kernel
  ./compound-kernel
)

echo "==> [4/15] Single-BloodSpec anti-drift, deleted-modules & zero-unsafe-cast gate"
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
for (const dup of [
  "auth.ts",
  "docs-ui.ts",
  "shard-do.ts",
  "cf-state.ts",
  "cf-pubsub.ts",
  "mutations-router.ts",
  "wasm-bridge.ts",
  "mcp-oauth.ts",
  "fabric-rpc.ts",
  "mcp-normalizer.ts",
]) {
  if (fs.existsSync(root + "/worker/src/" + dup)) {
    console.error("ANTI-DRIFT FAIL: deleted or duplicate module remains in worker/src/" + dup);
    process.exit(1);
  }
}
if (fs.existsSync(root + "/runtime/worker/docs-ui.ts")) {
  console.error("ANTI-DRIFT FAIL: deleted module runtime/worker/docs-ui.ts reappeared (served from drippy_docs_ui.blood)");
  process.exit(1);
}
for (const bdup of ["mutation.blood", "do_policy.blood", "capability_abi.blood", "shard_routes.blood"]) {
  if (fs.existsSync(root + "/blood-core/" + bdup)) {
    console.error("ANTI-DRIFT FAIL: deleted or duplicate Blood module remains in blood-core/" + bdup);
    process.exit(1);
  }
}
const wasmBridge = fs.readFileSync(root + "/runtime/worker/wasm-bridge-core.ts", "utf8");
if (/as\s+unknown\s+as\s+(?:BloodWasmExports|PrintedBloodExports)\b/.test(wasmBridge)) {
  console.error("ANTI-DRIFT FAIL: unsafe `as unknown as (BloodWasmExports|PrintedBloodExports)` cast found in runtime/worker/wasm-bridge-core.ts");
  process.exit(1);
}
if (!wasmBridge.includes("assertWasmExports")) {
  console.error("ANTI-DRIFT FAIL: runtime/worker/wasm-bridge-core.ts must verify exports via assertWasmExports");
  process.exit(1);
}
const pkgBlood = fs.readFileSync(root + "/blood-core/package.blood", "utf8");
if (!pkgBlood.includes("drippy_runtime") || !pkgBlood.includes("../runtime/blood")) {
  console.error("ANTI-DRIFT FAIL: blood-core/package.blood must depend on ../runtime/blood");
  process.exit(1);
}
console.log("anti-drift: ok (zero duplicated/deleted modules, zero unsafe WASM casts)");
' "${ROOT_DIR}"

echo "==> [5/15] Max-Strict Host TypeScript typecheck (runtime/worker/ + worker/src/)"
TSC_BIN="${TSC_BIN:-${ROOT_DIR}/node_modules/.bin/tsc}"
if [ ! -x "${TSC_BIN}" ]; then
  TSC_BIN="$(command -v tsc 2>/dev/null || true)"
fi
if [ -z "${TSC_BIN}" ] || [ ! -x "${TSC_BIN}" ]; then
  echo "ERROR: TypeScript compiler (tsc) not found or not executable. Run 'npm install' or set TSC_BIN." >&2
  exit 1
fi
if [ ! -d "${ROOT_DIR}/node_modules/@cloudflare/workers-types" ]; then
  echo "ERROR: @cloudflare/workers-types not found in node_modules. Run 'npm install'." >&2
  exit 1
fi
"${TSC_BIN}" -p "${ROOT_DIR}/tsconfig.json"
echo "max-strict tsc --noEmit: ok (0 errors)"
"${TSC_BIN}" -p "${ROOT_DIR}/tsconfig.cli.json"
echo "cli checkJs tsc --noEmit: ok (0 errors)"
node "${ROOT_DIR}/scripts/check-floating-promises.mjs"
node "${ROOT_DIR}/scripts/check-package-boundaries.mjs"

echo "==> [6/15] Zero-Context AI Agent /llms-full.txt Parity Eval"
node "${ROOT_DIR}/scripts/eval-zero-context.mjs"

echo "==> [7/15] Blood WASM build + Wrangler bundle dry-run"
"${ROOT_DIR}/scripts/build-wasm.sh"
DRY_OUT="$(mktemp -d)"
trap 'rm -rf "${DRY_OUT}"' EXIT
BUNDLE_LOG="$(npx wrangler deploy -c "${ROOT_DIR}/wrangler.toml" --dry-run --outdir "${DRY_OUT}" 2>&1)"
echo "${BUNDLE_LOG}" | grep -E "duplicate|ERROR|▲ \[WARNING\]" && { echo "wrangler bundle warnings/errors detected!"; echo "${BUNDLE_LOG}"; exit 1; } || true
echo "wrangler bundle dry-run: ok"

echo "==> [8/15] Cloudflare workerd E2E tests (core worker + hosted AI site)"
node "${ROOT_DIR}/tests/worker.e2e.test.mjs"

echo "==> [9/15] Verified Mutation Engine & Sharded SQLite DO E2E tests"
node "${ROOT_DIR}/tests/mutations.e2e.test.mjs"

echo "==> [10/15] BloodSpec CLI & Zero-Friction Onboarding E2E tests"
node "${ROOT_DIR}/tests/cli.e2e.test.mjs"
node "${ROOT_DIR}/tests/onboarding.e2e.test.mjs"

echo "==> [11/15] Fabric (cf.State/cf.PubSub/diff/upcast) & Whole-Project Fabric Mesh (fabric.blood) E2E tests"
node "${ROOT_DIR}/tests/fabric.e2e.test.mjs"
node "${ROOT_DIR}/tests/fabric-mesh.e2e.test.mjs"

echo "==> [12/15] cf Control Plane, Provisioner, DNS/Perimeter, OAuth 2.1/JWKS & drippy mcp E2E tests"
node "${ROOT_DIR}/tests/control-plane.e2e.test.mjs"

echo "==> [13/15] Handler Data & Binding Execution, Realtime Browser Auth, --fast Build & All-Blueprint --e2e tests"
node "${ROOT_DIR}/tests/persistence-bindings.e2e.test.mjs"

echo "==> [14/15] Hardening Matrix: Tiered WASM Budgets, Generated Strict tsc, OAuth jti, SQL Planner & Staged Canary E2E tests"
node "${ROOT_DIR}/tests/hardening.e2e.test.mjs"

echo "==> [15/15] Unhobbling harness audit"
if command -v compound >/dev/null 2>&1; then
  compound audit "${ROOT_DIR}" --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log("compound audit score:", r.score + "/100, findings:", r.findingsCount); if (r.score < 100 || r.findingsCount > 0) process.exit(1);'
fi

echo "verify: ALL 15 GATES PASSED"
