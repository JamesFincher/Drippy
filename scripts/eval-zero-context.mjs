/**
 * Deterministic Zero-Context AI Agent Documentation Parity Evaluator (`Spec Section 5.6`).
 *
 * Dynamically extracts:
 *   1. Every `@drippy.*` directive and binding kind / pure-intent alias from `cli/parser.mjs`
 *   2. Every `devKeys` credential from `runtime/protocol.json`
 *   3. Every Blood SDK capability & response helper from `runtime/blood/drippy_sdk.blood`
 *
 * Asserts 100% documentation coverage inside `renderLlmsFullTxt()` (the single-fetch
 * manual served at `/llms-full.txt` and `drippy://llms-full`), and enforces byte-for-byte
 * parity between `skills/drippy/SKILL.md === renderSkillMd()` and `install.sh === renderInstallSh()`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderInstallSh, renderLlmsFullTxt, renderSkillMd } from "../cli/guides.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const parserSrc = fs.readFileSync(path.join(ROOT_DIR, "cli/parser.mjs"), "utf8");
const protocol = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "runtime/protocol.json"), "utf8"));
const sdkSrc = fs.readFileSync(path.join(ROOT_DIR, "runtime/blood/drippy_sdk.blood"), "utf8");
const skillMdOnDisk = fs.readFileSync(path.join(ROOT_DIR, "skills/drippy/SKILL.md"), "utf8");
const installShOnDisk = fs.readFileSync(path.join(ROOT_DIR, "install.sh"), "utf8");

function extractRegexMatches(src, regex) {
  const out = [];
  const seen = new Set();
  let m;
  while ((m = regex.exec(src)) !== null) {
    const token = m[1];
    if (token && !seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

function extractSetStrings(src, constName) {
  const blockMatch = new RegExp(`const\\s+${constName}\\s*=\\s*new\\s+Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(src);
  if (!blockMatch) {
    throw new Error(`[ZERO_CTX_EVAL] Failed to locate 'const ${constName} = new Set([...])' in cli/parser.mjs`);
  }
  return extractRegexMatches(blockMatch[1], /"([^"]+)"/g);
}

function extractAliasKeys(src, constName) {
  const blockMatch = new RegExp(`const\\s+${constName}\\s*=\\s*\\{([\\s\\S]*?)\\};`).exec(src);
  if (!blockMatch) {
    throw new Error(`[ZERO_CTX_EVAL] Failed to locate 'const ${constName} = {...}' in cli/parser.mjs`);
  }
  return extractRegexMatches(blockMatch[1], /^\s*([a-z0-9_]+)\s*:/gm);
}

// 1. Dynamically extract all @drippy.* directives, binding kinds, and pure-intent aliases from cli/parser.mjs
const directives = extractRegexMatches(parserSrc, /\bdirective\s*===\s*"([a-z0-9_]+)"/g);
const bindingKinds = extractSetStrings(parserSrc, "VALID_BINDING_KINDS");
const bindingAliases = extractAliasKeys(parserSrc, "BINDING_KIND_ALIASES");

if (directives.length < 29) {
  throw new Error(`[ZERO_CTX_EVAL] Expected >= 29 @drippy.* directives in cli/parser.mjs, found ${directives.length}`);
}

// 2. Dynamically extract all devKeys from runtime/protocol.json
const devKeys = Object.values(protocol.devKeys || {});
if (devKeys.length < 3) {
  throw new Error(`[ZERO_CTX_EVAL] Expected >= 3 devKeys in runtime/protocol.json, found ${devKeys.length}`);
}

// 3. Dynamically extract all Blood SDK user-facing capability & response helpers from runtime/blood/drippy_sdk.blood
const sdkHelpers = extractRegexMatches(sdkSrc, /^priv\s+fn\s+(drippy_[a-z0-9_]+)\s*\(/gm);
const requiredCapHelpers = [
  "drippy_await",
  "drippy_await_all",
  "drippy_db_insert",
  "drippy_db_select",
  "drippy_db_get",
  "drippy_db_update",
  "drippy_db_delete",
  "drippy_sql_query",
  "drippy_sql_exec",
  "drippy_kv_get",
  "drippy_kv_put",
  "drippy_kv_delete",
  "drippy_r2_get",
  "drippy_r2_put",
  "drippy_r2_delete",
  "drippy_queue_send",
  "drippy_ai_run",
  "drippy_vector_query",
  "drippy_vector_upsert",
  "drippy_rpc_query",
  "drippy_rpc_mutate",
];
for (const reqFn of requiredCapHelpers) {
  if (!sdkHelpers.includes(reqFn)) {
    sdkHelpers.push(reqFn);
  }
}

const llmsFull = renderLlmsFullTxt();
const failures = [];

for (const dir of directives) {
  const tag = `@drippy.${dir}`;
  if (!llmsFull.includes(tag)) {
    failures.push(`Missing directive '${tag}' in renderLlmsFullTxt()`);
  }
}

for (const kind of [...bindingKinds, ...bindingAliases]) {
  const quotedOrCode = new RegExp(`(?:\`|")${kind}(?:\`|")`);
  if (!quotedOrCode.test(llmsFull)) {
    failures.push(`Missing @drippy.binding kind/alias '${kind}' in renderLlmsFullTxt()`);
  }
}

for (const key of devKeys) {
  if (!llmsFull.includes(key)) {
    failures.push(`Missing protocol devKey '${key}' in renderLlmsFullTxt()`);
  }
}

for (const fnName of sdkHelpers) {
  if (!llmsFull.includes(fnName)) {
    failures.push(`Missing Blood SDK helper '${fnName}' in renderLlmsFullTxt()`);
  }
}

if (skillMdOnDisk !== renderSkillMd()) {
  failures.push("skills/drippy/SKILL.md is out of sync with renderSkillMd() in cli/guides.mjs");
}

if (installShOnDisk !== renderInstallSh()) {
  failures.push("install.sh is out of sync with renderInstallSh() in cli/guides.mjs");
}

const summary = {
  ok: failures.length === 0,
  directivesChecked: directives.length,
  bindingKindsChecked: bindingKinds.length + bindingAliases.length,
  devKeysChecked: devKeys.length,
  sdkHelpersChecked: sdkHelpers.length,
  skillMdSynced: skillMdOnDisk === renderSkillMd(),
  installShSynced: installShOnDisk === renderInstallSh(),
  llmsFullBytes: Buffer.byteLength(llmsFull, "utf8"),
  failures,
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(summary, null, 2));
} else if (summary.ok) {
  console.log(
    `zero-context eval: ok (${summary.directivesChecked} directives, ${summary.bindingKindsChecked} binding kinds/aliases, ${summary.devKeysChecked} dev keys, ${summary.sdkHelpersChecked} Blood SDK helpers, SKILL.md & install.sh byte-identical)`
  );
} else {
  console.error("ZERO-CONTEXT EVAL FAILED:");
  for (const f of failures) {
    console.error(`  - ${f}`);
  }
}

process.exit(summary.ok ? 0 : 1);
