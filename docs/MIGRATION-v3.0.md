# Migrating from BloodWorker `v2.x` to `v3.0.0`

BloodWorker `v3.0.0` is a **clean-slate hard-cut release** that launches **`https://bloodworker.dev`** and permanently removes all pre-3.0 legacy naming aliases across the compiler, Blood SDK, Cloudflare Durable Objects, HTTP headers, CLI, MCP server, and container images.

---

## 1. Breaking Renames Checklist

| Layer | Previous (`v2.x`) | Canonical `v3.0.0` |
|---|---|---|
| **Website & Repo** | pre-3.0 repository URL | `https://bloodworker.dev` · `github.com/JamesFincher/bloodworker` |
| **CLI Binaries** | legacy binary alias | `bloodworker` (short alias: `bw`) |
| **Directives** | legacy directive prefix | `@bloodworker.*` and short alias `@bw.*` |
| **Blood SDK Types** | legacy `Ctx`/`Resp`/`Effect`/`Tenant` prefixes | `BwCtx`, `BwResp`, `BwEffect`, `BwTenant`, `BwKv`, `BwR2Put`, `BwRpcCall` |
| **Blood SDK Helpers** | legacy helper prefix | `bw_json`, `bw_error`, `bw_await`, `bw_await_all`, `bw_db_*`, `bw_sql_*`, `bw_state_*`, `bw_kv_*`, `bw_r2_*`, `bw_pubsub_*`, `bw_rpc_*`, `bw_row_*` |
| **HTTP Headers** | legacy `X-*` prefix | `X-BloodWorker-*` / `x-bloodworker-*` |
| **Env Vars** | legacy `*_API_KEYS` / `*_APPROVAL_SECRET` / `*_DEV_MODE` | `BLOODWORKER_API_KEYS`, `BLOODWORKER_APPROVAL_SECRET`, `BLOODWORKER_DEV_MODE`, `BLOODWORKER_EDGE_READ_FAST_PATH` |
| **Workspace Build Dir** | legacy hidden dir | `.bw/` (keeps tracked `.bloodworker/design.lock` separate) |
| **Durable Object Classes** | legacy DO class names | `BwServiceDO`, `BwShardDO`, `BwStateDO`, `BwRoomDO`, `BwLedgerDO` |
| **Durable Object Bindings** | legacy DO binding names | `BW_SERVICE`, `BW_SHARD`, `BW_STATE`, `BW_ROOM`, `BW_LEDGER` |
| **Internal SQLite Tables** | legacy runtime table prefix | Reserved `bw_*` / `_bw_*` (`bw_budgets`, `bw_idempotency`, `bw_used_nonces`, `bw_dev_vectors`, `bw_effect_journal`, `bw_outbox`, `bw_workflow_instances`, `bw_workflow_attempts`, `bw_workflow_reviews`) |
| **MCP Tools & Resources** | duplicate legacy tool aliases | 14 deduplicated `bloodworker.*` tools, 3 `bloodworker.*` prompts, `bloodworker://llms-full`, `bloodworker://spec`, `bloodworker://skill`, `bloodworker://guide/<topic>` |
| **DevContainer / Docker Image** | `ghcr.io/jamesfincher/bloodworker:v1.4.0` | `ghcr.io/jamesfincher/bloodworker:v3.0.0` |

---

## 2. Behavioral Hardening in `v3.0.0`

1. **Reserved `bw_*` / `_bw_*` SQL Tables & Single-Quoted Identifiers Rejected**:
   - User `@bloodworker.table` declarations starting with `bw_` or `_bw_` now fail at parse time.
   - Raw SQL queries/execs referencing `bw_*`/`_bw_*` tables, using SQLite single-quoted table identifiers (`SELECT * FROM 'orders'`), or running runtime DDL (`DROP`/`ALTER`/`CREATE`/`PRAGMA`/`ATTACH`/`DETACH`/`VACUUM`/`REINDEX`) now fail closed (`403`) across build-time `sql-verify`, Blood WASM `bw_service_policy`, and the host SQLite driver.
2. **Production Rate Budgets Enforce Durable Objects by Default**:
   - `canUseEdgeReadFastPath` is disabled by default in production for `cost > 0` routes (set `BLOODWORKER_EDGE_READ_FAST_PATH="true"` only if you intentionally want isolate-local read budgets).
   - `PERF-01` stateless fast-path executes only for `GET|HEAD /health` and `cost === 0` pure reads.
3. **Candidate Inventory Covers Both `@bloodworker.design_ref` and `@bw.design_ref`**:
   - Both directive spellings are hashed into signed release evidence and trigger drift abort on post-verify edits.
4. **Bounded SQLite Retention in Durable Objects**:
   - `BwLedgerDO` and `BwServiceDO` automatically prune expired buckets, `'committed'` effect-journal rows, terminal non-recovery workflow instances/attempts, and old workflow reviews (4096-row caps).

---

## 3. Cloudflare Durable Objects Cutover (Upgrading an Existing Worker)

If you previously deployed a `v2.x` Worker to Cloudflare whose remote `migration_tag` was already `"v3"` with pre-3.0 DO class names, Wrangler's `getMigrationsToUpload` will send zero migration steps if your local `wrangler.toml` ends at `tag = "v3"`.

- **For stateless/re-provisionable Workers (e.g., docs/demo/staging)**: Delete the legacy Worker once before deploying `v3.0.0` so fresh `v1..v3` SQLite DO migrations (`BwLedgerDO`, `BwShardDO`, `BwStateDO`, `BwRoomDO`) provision cleanly:
  ```sh
  npx wrangler delete --name <worker-name> --force
  npm run deploy
  ```
- **For stateful production Workers preserving DO data**: Add an explicit `v4` `renamed_classes` migration in `wrangler.toml` mapping your legacy DO class names to `BwServiceDO` / `BwShardDO` / `BwStateDO` / `BwRoomDO` / `BwLedgerDO` before deploying.

---

## 4. Reinstalling the CLI & Agent Skill

```sh
curl -fsSL https://bloodworker.dev/install.sh | sh -s -- --install-skill
export PATH="$HOME/.bloodworker/bin:$HOME/.blood/bin:$PATH"
bloodworker doctor --smoke
bloodworker guide migration
```
