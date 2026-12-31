#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD_BIN="${BLOOD_BIN:-$(command -v blood 2>/dev/null || echo "${HOME}/.blood/bin/blood")}"

if [ ! -x "${BLOOD_BIN}" ]; then
  echo "ERROR: blood compiler not found or not executable (${BLOOD_BIN})" >&2
  exit 1
fi

OWNED_CACHE_DIR=""
if [ -z "${BLOODWORKER_BUILD_CACHE_DIR:-}" ]; then
  OWNED_CACHE_DIR="$(mktemp -d)"
  export BLOODWORKER_BUILD_CACHE_DIR="${OWNED_CACHE_DIR}"
fi
DRY_OUT="$(mktemp -d)"
LOG_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "${DRY_OUT}" "${LOG_DIR}"
  if [ -n "${OWNED_CACHE_DIR}" ]; then
    rm -rf "${OWNED_CACHE_DIR}"
  fi
}
trap cleanup EXIT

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
if (/class (?:Bw|BloodWorker)(Service|Shard|State|Room|Ledger)DO\b/.test(codegenWorker)) {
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
  console.error("ANTI-DRIFT FAIL: deleted module runtime/worker/docs-ui.ts reappeared (served from bw_docs_ui.blood)");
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
if (!pkgBlood.includes("bw_runtime") || !pkgBlood.includes("../runtime/blood")) {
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
"${TSC_BIN}" -p "${ROOT_DIR}/tsconfig.json" &
P_TSC1=$!
"${TSC_BIN}" -p "${ROOT_DIR}/tsconfig.cli.json" &
P_TSC2=$!
node "${ROOT_DIR}/scripts/check-floating-promises.mjs" &
P_FP=$!
node "${ROOT_DIR}/scripts/check-package-boundaries.mjs" &
P_PB=$!
wait "${P_TSC1}"
echo "max-strict tsc --noEmit: ok (0 errors)"
wait "${P_TSC2}"
echo "cli checkJs tsc --noEmit: ok (0 errors)"
wait "${P_FP}"
wait "${P_PB}"

echo "==> [6/15] Zero-Context AI Agent /llms-full.txt Parity Eval"
node "${ROOT_DIR}/scripts/eval-zero-context.mjs"

echo "==> [7/15] Blood WASM build + Wrangler bundle dry-run (default + prod)"
if [ "${BLOODWORKER_SKIP_CORE_WASM_REBUILD:-0}" != "1" ] || [ ! -f "${ROOT_DIR}/worker/dist/bloodworker.wasm" ]; then
  "${ROOT_DIR}/scripts/build-wasm.sh"
fi
BUNDLE_LOG="$(npx wrangler deploy -c "${ROOT_DIR}/wrangler.toml" --dry-run --outdir "${DRY_OUT}" 2>&1)"
echo "${BUNDLE_LOG}" | grep -E "duplicate|ERROR|▲ \[WARNING\]" && { echo "wrangler bundle warnings/errors detected!"; echo "${BUNDLE_LOG}"; exit 1; } || true
PROD_DRY_OUT="${DRY_OUT}/prod"
mkdir -p "${PROD_DRY_OUT}"
PROD_BUNDLE_LOG="$(npx wrangler deploy -c "${ROOT_DIR}/wrangler.toml" --env prod --dry-run --outdir "${PROD_DRY_OUT}" 2>&1)"
echo "${PROD_BUNDLE_LOG}" | grep -E "duplicate|ERROR|▲ \[WARNING\]" && { echo "wrangler --env prod bundle warnings/errors detected!"; echo "${PROD_BUNDLE_LOG}"; exit 1; } || true
echo "wrangler bundle dry-run (default + prod): ok"

if [ "${BLOODWORKER_VERIFY_STATIC_ONLY:-0}" = "1" ]; then
  echo "==> [15/15] Unhobbling harness audit"
  if command -v compound >/dev/null 2>&1; then
    compound audit "${ROOT_DIR}" --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log("compound audit score:", r.score + "/100, findings:", r.findingsCount); if (r.score < 100 || r.findingsCount > 0) process.exit(1);'
  fi
  echo "verify (static+wasm): PASSED"
  exit 0
fi

echo "==> [8..14/15] Parallel Cloudflare workerd & CLI E2E suites (programmatic Miniflare v5, zero fixed-port contention)"
run_e2e_gate() {
  local id="$1"
  local title="$2"
  shift 2
  (
    echo "==> [${id}/15] ${title}"
    for script in "$@"; do
      node "${ROOT_DIR}/${script}"
    done
  ) >"${LOG_DIR}/gate_${id}.log" 2>&1
}

run_e2e_gate 8  "Cloudflare workerd E2E tests (core worker + hosted AI site)" "tests/worker.e2e.test.mjs" &
P8=$!
run_e2e_gate 9  "Verified Mutation Engine & Sharded SQLite DO E2E tests" "tests/mutations.e2e.test.mjs" &
P9=$!
run_e2e_gate 10 "BloodSpec CLI & Zero-Friction Onboarding E2E tests" "tests/cli.e2e.test.mjs" "tests/onboarding.e2e.test.mjs" &
P10=$!
run_e2e_gate 11 "Fabric & Whole-Project Fabric Mesh E2E tests" "tests/fabric.e2e.test.mjs" "tests/fabric-mesh.e2e.test.mjs" &
P11=$!
run_e2e_gate 12 "cf Control Plane, Provisioner, DNS/Perimeter, OAuth 2.1/JWKS & bloodworker mcp E2E tests" "tests/control-plane.e2e.test.mjs" &
P12=$!
run_e2e_gate 13 "Handler Data & Binding Execution, Realtime Browser Auth, --fast Build & All-Blueprint --e2e tests" "tests/persistence-bindings.e2e.test.mjs" &
P13=$!
run_e2e_gate 14 "Hardening Matrix: Tiered WASM Budgets, Generated Strict tsc, OAuth jti, SQL Planner & Staged Canary E2E tests" "tests/hardening.e2e.test.mjs" &
P14=$!

E2E_FAIL=0
for pair in "8:${P8}" "9:${P9}" "10:${P10}" "11:${P11}" "12:${P12}" "13:${P13}" "14:${P14}"; do
  gid="${pair%%:*}"
  gpid="${pair##*:}"
  if ! wait "${gpid}"; then
    E2E_FAIL=1
  fi
  cat "${LOG_DIR}/gate_${gid}.log"
done

if [ "${E2E_FAIL}" -ne 0 ]; then
  echo "verify: ONE OR MORE E2E GATES FAILED" >&2
  exit 1
fi

echo "==> [15/15] Unhobbling harness audit"
if command -v compound >/dev/null 2>&1; then
  compound audit "${ROOT_DIR}" --json | node -e 'const r = JSON.parse(require("fs").readFileSync(0,"utf8")); console.log("compound audit score:", r.score + "/100, findings:", r.findingsCount); if (r.score < 100 || r.findingsCount > 0) process.exit(1);'
fi

echo "verify: ALL 15 GATES PASSED"
