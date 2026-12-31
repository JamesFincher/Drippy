#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BLOOD_BIN="${BLOOD_BIN:-$(command -v blood 2>/dev/null || echo "${HOME}/.blood/bin/blood")}"

echo "==> Regenerating & verifying Blood -> TypeScript ABI (runtime/worker/blood-abi.generated.ts)"
node "${ROOT_DIR}/scripts/emit-ts-abi.mjs"

if [ ! -x "${BLOOD_BIN}" ]; then
  echo "Error: blood compiler not found. Install pinned Blood 0.0.25 via: curl -fsSL https://blood-lang.org/install.sh | sh -s -- --version 0.0.25" >&2
  exit 1
fi

if [ -z "${BLOOD_WASM_LD:-}" ]; then
  if command -v wasm-ld >/dev/null 2>&1; then
    BLOOD_WASM_LD="$(command -v wasm-ld)"
  elif command -v brew >/dev/null 2>&1 && [ -x "$(brew --prefix lld 2>/dev/null)/bin/wasm-ld" ]; then
    BLOOD_WASM_LD="$(brew --prefix lld)/bin/wasm-ld"
  elif [ -x "/opt/homebrew/opt/lld/bin/wasm-ld" ]; then
    BLOOD_WASM_LD="/opt/homebrew/opt/lld/bin/wasm-ld"
  elif [ -x "/usr/local/opt/lld/bin/wasm-ld" ]; then
    BLOOD_WASM_LD="/usr/local/opt/lld/bin/wasm-ld"
  fi
fi

if [ -z "${BLOOD_WASM_LD:-}" ] || [ ! -x "${BLOOD_WASM_LD}" ]; then
  echo "Error: wasm-ld not found. Install lld (e.g. 'brew install lld') or set BLOOD_WASM_LD." >&2
  exit 1
fi

mkdir -p "${ROOT_DIR}/worker/dist"
echo "==> Compiling BloodWorker Blood core -> worker/dist/bloodworker.wasm (--target wasm32-unknown-unknown --emit cdylib --opt 3 --lto full)"
(
  cd "${ROOT_DIR}/blood-core"
  BLOOD_WASM_LD="${BLOOD_WASM_LD}" "${BLOOD_BIN}" build bloodworker \
    --target wasm32-unknown-unknown \
    --emit cdylib \
    --opt 3 \
    --lto full \
    -o "${ROOT_DIR}/worker/dist/bloodworker.wasm"
)
ls -lh "${ROOT_DIR}/worker/dist/bloodworker.wasm"
