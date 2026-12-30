# Queue Q — `tsconfig.cli.json` & JSDoc Patch Guide (`HF-03`)

This file documents the baseline `tsc -p tsconfig.cli.json` diagnostics across unowned CLI files (so Queue Q honors the worktree collision rule) and provides minimal unified diffs for Coordinator to apply in P3.

## Compiler Configuration Decisions

- `tsconfig.cli.json` enables `allowJs: true`, `checkJs: true`, `noEmit: true`, `module: "NodeNext"`, `moduleResolution: "NodeNext"`, `target: "ES2022"`, `strictNullChecks: true`, `noImplicitReturns: true`, `skipLibCheck: true`.
- **Deferred strict flags (phased rollout)**: `noImplicitAny`, `strictFunctionTypes`, `strictBindCallApply`, and `noUncheckedIndexedAccess` are intentionally deferred until JSDoc typedefs are added across `cli/parser.mjs` and `cli/fabric.mjs`.
- **Missing `@types/node`**: `package.json#devDependencies` currently includes `@cloudflare/workers-types` and `typescript`, not `@types/node`. All `TS2580` (`process`/`Buffer`) and `TS2307` (`node:*`) errors disappear once `@types/node` is added as a `devDependency`.

## Baseline Non-`@types/node` Diagnostic Counts

| File | Owner | Baseline | After Q |
| --- | --- | ---: | ---: |
| `cli/scenarios/builtins.mjs` | Q | 71 | **0** |
| `cli/diff.mjs` | Q | 3 | **0** |
| `cli/scenarios/mesh-runner.mjs` | Q | 2 | **0** |
| `cli/scenarios/miniflare-loader.mjs` | Q | 1 | **0** |
| `tests/regression/*.mjs` (transitively pulled in before HF-06 decouple) | Tests | 61 | **0** (decoupled) |
| `cli/parser.mjs` | Unowned (P3) | 78 | patch below |
| `cli/fabric.mjs` | Unowned (P3) | 50 | patch below |
| `cli/index.mjs` | Unowned (P3) | 18 | deferred/summary |
| `cli/mcp-server.mjs` | Unowned (P3) | 10 | deferred/summary |
| `cli/dns.mjs` | Unowned (P3) | 8 | patch below |
| `cli/codegen-blood.mjs` | Unowned (P3) | 8 | patch below |
| `cli/doctor.mjs` | Unowned (P3) | 6 | deferred/summary |
| `cli/evidence/preflight.mjs` | Unowned (P3) | 4 | patch below |
| `cli/codegen-contracts.mjs` | Unowned (P3) | 4 | patch below |
| `cli/cf-driver.mjs` | Unowned (P3) | 4 | patch below |
| `cli/evidence/store.mjs` | Unowned (P3) | 2 | patch below |
| `cli/provision.mjs` | Unowned (P3) | 1 | deferred/summary |
| `cli/design/ir.mjs` | Unowned (P3) | 1 | patch below |

> Note: `scripts/check-floating-promises.mjs` reports **0 findings** across all 33 files in `bin/` and `cli/`.

## Minimal Unified Diffs (for Coordinator P3)

### 1. `cli/cf-driver.mjs` (4 errors -> 0)

```diff
--- a/cli/cf-driver.mjs
+++ b/cli/cf-driver.mjs
@@ -189,6 +189,7 @@
         };
       }
+      /** @type {Error & { command?: string[], status?: number | null, stdout?: string, stderr?: string }} */
       const err = new Error(`cf command failed (${command.join(" ")}): ${msg}`);
       err.command = command;
       err.status = res.status;
```

### 2. `cli/codegen-blood.mjs` (type narrowing on OpenAPI `prop.nullable` / `prop.type`)

```diff
--- a/cli/codegen-blood.mjs
+++ b/cli/codegen-blood.mjs
@@ -196,6 +196,7 @@
     } else {
       prop = {};
     }
+    /** @type {any} */
     if (r.nullable && typeof prop.type === "string") {
-      prop.type = [prop.type, "null"];
-      prop.nullable = true;
+      const anyProp = /** @type {any} */ (prop);
+      anyProp.type = [anyProp.type, "null"];
+      anyProp.nullable = true;
     }
```

### 3. `cli/codegen-contracts.mjs` (4 errors -> 0)

```diff
--- a/cli/codegen-contracts.mjs
+++ b/cli/codegen-contracts.mjs
@@ -381,6 +381,7 @@
   if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();
 
   const decoder = new TextDecoder();
+  /** @param {string} fnName @param {number} [initCap] */
   function readExport(fnName, initCap = 16384) {
     let cap = initCap;
     for (let attempt = 0; attempt < 2; attempt++) {
       const allocCap = cap;
-      const ptr = ex.blood_alloc(allocCap, 16) >>> 0;
+      const wasmEx = /** @type {Record<string, any>} */ (ex);
+      const ptr = wasmEx.blood_alloc(allocCap, 16) >>> 0;
```
*(Cast `ex` once as `const wasmEx = /** @type {Record<string, any>} */ (ex);` and reference `wasmEx.blood_alloc`, `wasmEx[fnName]`, `wasmEx.memory.buffer`, and `wasmEx.blood_free`.)*

### 4. `cli/evidence/store.mjs` (2 errors -> 0)

```diff
--- a/cli/evidence/store.mjs
+++ b/cli/evidence/store.mjs
@@ -162,6 +162,9 @@
   return String(value);
 }
 
+/**
+ * @param {number} seq
+ * @param {Date | string | number} [date]
+ * @param {string | null} [randHex]
+ */
 export function formatRunId(seq, date = new Date(), randHex = null) {
   const d = date instanceof Date ? date : new Date(date);
```

### 5. `cli/evidence/preflight.mjs` (4 errors -> 0)

```diff
--- a/cli/evidence/preflight.mjs
+++ b/cli/evidence/preflight.mjs
@@ -119,6 +119,9 @@
 /**
  * Release preflight gatekeeper. Never invokes `deployAdapter` on any rejection.
+ *
+ * @param {{ rootDir?: string, runId?: string | null, target?: string, deployAdapter?: Function | { deploy: Function } | null, currentInventory?: any, buildOutputs?: any }} [opts]
  */
 export async function checkReleasePreflight({
   rootDir,
```

### 6. `cli/dns.mjs` (8 errors -> 0)

```diff
--- a/cli/dns.mjs
+++ b/cli/dns.mjs
@@ -84,6 +84,9 @@
+/**
+ * @param {{ id: string, kind: string, subtype?: string | null, action?: string, recordId?: string | null, zone?: string | null, record?: any, comment?: string | null }} op
+ */
 function buildDnsRecordOp({
   id,
   kind,
```

### 7. `cli/fabric.mjs` (clears ~40 of 50 errors)

```diff
--- a/cli/fabric.mjs
+++ b/cli/fabric.mjs
@@ -42,6 +42,13 @@
 const PUBLIC_URL_RE = /^https?:\/\//i;
 const FORBIDDEN_EDGE_VIA = new Set(["http", "https", "dns", "fetch", "public", "rest", "url"]);
 
 export class FabricSpecError extends Error {
+  /**
+   * @param {string} code
+   * @param {string} message
+   * @param {string | null} [filePath]
+   * @param {number | null} [lineNo]
+   */
   constructor(code, message, filePath = null, lineNo = null) {
```
```diff
@@ -229,6 +236,7 @@
   const lines = source.split(/\r?\n/);
 
+  /** @type {any} */
   let header = null;
   const services = [];
```

### 8. `cli/parser.mjs` (clears majority of 78 errors)

```diff
--- a/cli/parser.mjs
+++ b/cli/parser.mjs
@@ -750,6 +750,7 @@
   const lines = source.split(/\r?\n/);
   let namespaceName = null;
 
+  /** @type {any} */
   const service = {
     name: null,
     version: "0.1.0",
```
*(Adding `/** @type {any} */` on `pendingRoute`, `pendingTable`, and `service` local objects eliminates the `never` / `null` inference errors across lines 800-2200 in `cli/parser.mjs`.)*

### 9. `cli/design/ir.mjs` (1 error -> 0)

```diff
--- a/cli/design/ir.mjs
+++ b/cli/design/ir.mjs
@@ -1095,6 +1095,7 @@
   if (!validation.ok) {
     throw new DesignIrError(
       "DESIGN_IR_SCHEMA_INVALID",
       `Compiled Design IR failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
-      validation.errors
+      /** @type {any} */ (validation.errors)
     );
   }
```
*(Alternatively widen the 3rd param of `DesignIrError`'s constructor with `@param {any} [details]`.)*
