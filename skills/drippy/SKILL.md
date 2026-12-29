---
name: drippy
description: Build, formally verify, and deploy Cloudflare Workers microservices in Blood 0.0.25 using Drippy (single-file BloodSpec service.blood -> zero-import Blood WASM + Cloudflare Worker + OpenAPI/MCP/SDKs). Use whenever writing Blood 0.0.25 services, printing Drippy blueprints, or targeting Cloudflare Workers with Blood WASM.
---

# Drippy + Blood 0.0.25 Agent Skill

When building edge APIs or microservices with Drippy:

1. **Always check exact syntax offline** via `drippy guide <topic>` (`overview`, `blood`, `spec`, `blueprints`, `verify`, `deploy`, `mutations`, `fabric`, `traps`) or `blood guide <topic>`.
2. **Start from a printed blueprint** rather than hand-writing boilerplate:
   - `drippy print api my-svc --name my-svc`
   - `drippy print ledger billing --name billing --shard tenant_id`
   - `drippy print webhook-hub hooks --name hooks --providers stripe,github`
   - `drippy print realtime-room chat --name chat --resumable`
   - `drippy print rag-agent agent --name agent --vectorize --ai-search --memory`
3. **Keep `service.blood` 100% valid Blood 0.0.25:**
   - Top-of-file directives use `// @drippy.service ...`, `// @drippy.middleware ...`, `// @drippy.table ...`, `// @drippy.secret ...`, `// @drippy.binding ...`.
   - Route directives attach directly above handlers with `/// @drippy.route ...`, `/// @drippy.extract ...`, `/// @drippy.validate ...`, `/// @drippy.example ...` (no blank line before `pub fn`).
   - Follow Blood's 5 laws: no `let mut`; repeat `mut`/`move` at call sites; `.len()` not `.len`; dot paths `std.json.Value` not `::`; dot-prefixed variants `.Some(v)`/`.None`/`.Ok(v)`/`.Err(e)`; `x.to_u64()` not `as`; `//` comments only; escape literal `$` as `$$`.
4. **Verify before deploying:** Always run `drippy verify <dir>` (`blood check` 0 diagnostics, `blood lint` 0 findings, `blood test` + `@budget` 0-alloc + `pkg/verify` proofs, `<150 KB` gzipped WASM).
5. **v0.5.0 Fabric & Multi-Tenancy:** Every sharded or `tenant_required=true` route MUST declare `/// @drippy.needs cf.Tenant` (fails `drippy verify` with `MISSING_TENANT_EFFECT` otherwise). Run `drippy diff old.blood new.blood` for zero-downtime schema/contract evolution (`@drippy.upcast`, `@drippy.deprecated`). Live `cf.State` (`/v1/state/{ns}/*`), `cf.PubSub` WebSocket Hibernation (`/v1/rooms/{room_id}/ws|stream|messages`), and reactive shard mutation sync (`/v1/shards/{shard_id}/stream`) are built in.
6. **Security boundary:** Never use pre-alpha Blood `std.crypto` or `pkg/tls`. Keep TLS, Bearer SHA-256 verification, HMAC-SHA256 `X-Approval-Token` / `X-Webhook-Signature` checks in Cloudflare Web Crypto, atomic budgets & idempotency in `DrippyServiceDO` SQLite, and fail-closed `DRIPPY_DEV_MODE="false"`.
