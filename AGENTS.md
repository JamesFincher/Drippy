# BloodWorker (bloodworker.dev) Engineering Rules

Keep context lean and evidence-first.

1. **Architecture Invariant**: Routing, capability/safety-tier enforcement, FastAPI schema validation, self-healing `422` repair synthesis, OpenAPI 3.1 / `/llms.txt` / MCP generation, and token-budget shaping live in `blood-core/` compiled to WebAssembly (`worker/dist/bloodworker.wasm`). Keep `worker/src/` a thin Cloudflare Workers edge shell.
2. **Blood Verification First**: Run `blood test`, `blood --json check`, and `blood lint --json` inside `blood-core/` (or `./scripts/verify.sh`) after edits. Never ship unaudited pre-alpha Blood `std.crypto` or `pkg/tls` in production.
3. **WASM Memory ABI Discipline**: Preserve original allocation sizes across `blood_alloc`/`blood_free` (even during dynamic buffer growth retries) and always re-acquire `Uint8Array(memory.buffer)` views after any WASM call that may trigger `memory.grow`.
4. **Zero-Allocation Hot Path**: Preserve the `@budget(max_heap_allocs: 0, max_buffer_copies: 0)` constraint on `match_pattern_zero_alloc` and verify formal safety invariants with `pkg/verify` and `verify.breaks`.
5. **Independent Review**: Run deterministic checks first (`./scripts/verify.sh`), then a single completion-time cross-model review (`cross_review` / `compound review --producer gemini --blood`) rather than self-grading.
6. **Honest Metrics**: Report measured wall-clock latency, binary size, and benchmark deltas verbatim, including regressions.
