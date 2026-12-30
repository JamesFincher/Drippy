/**
 * Deterministic Zero-Context AI Agent Documentation Parity & Quality Evaluator (`Spec Section 5.6`).
 *
 * Dynamically verifies:
 *   1. Every `@drippy.*` directive and binding kind / pure-intent alias from `cli/parser.mjs`
 *   2. Every `devKeys` credential from `runtime/protocol.json`
 *   3. Every Blood SDK capability & response helper from `runtime/blood/drippy_sdk.blood`
 *   4. Byte-for-byte parity between `skills/drippy/SKILL.md === renderSkillMd()` and `install.sh === renderInstallSh()`
 *   5. Anti-Staleness Guard: zero stale/contradictory claims in `renderLlmsFullTxt()`
 *   6. Topic Budget Guard: `renderSkillMd() <= 10,000` chars and every guide topic `<= 10,000` chars
 *   7. Executable Snippet Parse Guard: every ```blood block containing `// @drippy.service`
 *      in `renderLlmsFullTxt()` and `renderSkillMd()` parses cleanly via `parseBloodSpec(...)`
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  GUIDE_TOPICS,
  GUIDE_TOPIC_NAMES,
  renderInstallSh,
  renderLlmsFullTxt,
  renderSkillMd,
} from "../cli/guides.mjs";
import { parseBloodSpec } from "../cli/parser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const MAX_SKILL_CHARS = 10_000;
const MAX_TOPIC_CHARS = 10_000;

const parserSrc = fs.readFileSync(path.join(ROOT_DIR, "cli/parser.mjs"), "utf8");
const protocol = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "runtime/protocol.json"), "utf8"));
const sdkSrc = fs.readFileSync(path.join(ROOT_DIR, "runtime/blood/drippy_sdk.blood"), "utf8");
const skillMdOnDisk = fs.readFileSync(path.join(ROOT_DIR, "skills/bloodworker/SKILL.md"), "utf8");
const legacySkillMdOnDisk = fs.readFileSync(path.join(ROOT_DIR, "skills/drippy/SKILL.md"), "utf8");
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

function extractBloodServiceSnippets(markdown) {
  const snippets = [];
  const fenceRe = /```blood\r?\n([\s\S]*?)```/g;
  let m;
  while ((m = fenceRe.exec(markdown)) !== null) {
    const code = m[1];
    if (code.includes("// @drippy.service") || code.includes("// @bloodworker.service") || code.includes("// @bw.service")) {
      snippets.push(code);
    }
  }
  return snippets;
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
const skillMd = renderSkillMd();
const installSh = renderInstallSh();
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

if (skillMdOnDisk !== skillMd) {
  failures.push("skills/bloodworker/SKILL.md is out of sync with renderSkillMd() in cli/guides.mjs");
}
if (legacySkillMdOnDisk !== skillMd) {
  failures.push("skills/drippy/SKILL.md is out of sync with renderSkillMd() in cli/guides.mjs");
}

if (installShOnDisk !== installSh) {
  failures.push("install.sh is out of sync with renderInstallSh() in cli/guides.mjs");
}

// 5. Anti-Staleness Guard: forbid stale/contradictory claims in renderLlmsFullTxt()
const staleChecks = [
  { label: "stale roadmap claim 'v0.5.0-v0.6.0'", re: /v0\.5\.0-v0\.6\.0/ },
  { label: "deleted file 'blood-core/mutation.blood'", re: /blood-core\/mutation\.blood/ },
  { label: "deleted file 'docs-ui.ts'", re: /docs-ui\.ts/ },
  {
    label: "@drippy.service falsely claiming auth=\"required|public|hmac\"",
    re: /@drippy\.service[^\n]*auth="[^"]*hmac[^"]*"/,
  },
];
for (const chk of staleChecks) {
  if (chk.re.test(llmsFull)) {
    failures.push(`Anti-staleness violation in renderLlmsFullTxt(): found ${chk.label}`);
  }
}

// 6. Topic Budget Guard: keep SKILL.md and every individual guide topic <= 10,000 chars
const topicChars = {};
let maxTopicChars = 0;
if (skillMd.length > MAX_SKILL_CHARS) {
  failures.push(`SKILL.md length (${skillMd.length} chars) exceeds budget (${MAX_SKILL_CHARS} chars)`);
}
for (const topicName of GUIDE_TOPIC_NAMES) {
  const len = GUIDE_TOPICS[topicName].body.length;
  topicChars[topicName] = len;
  if (len > maxTopicChars) maxTopicChars = len;
  if (len > MAX_TOPIC_CHARS) {
    failures.push(`Guide topic '${topicName}' length (${len} chars) exceeds budget (${MAX_TOPIC_CHARS} chars)`);
  }
}

// 7. Executable Snippet Parse Guard: parse every ```blood block with `// @drippy.service` via parseBloodSpec
const llmsSnippets = extractBloodServiceSnippets(llmsFull);
const skillSnippets = extractBloodServiceSnippets(skillMd);
if (llmsSnippets.length < 1) {
  failures.push("Executable snippet guard found 0 ```blood blocks with // @drippy.service in renderLlmsFullTxt()");
}
if (skillSnippets.length < 1) {
  failures.push("Executable snippet guard found 0 ```blood blocks with // @drippy.service in renderSkillMd()");
}

let snippetsParsed = 0;
for (const [sourceLabel, list] of [
  ["llms-full.txt", llmsSnippets],
  ["SKILL.md", skillSnippets],
]) {
  for (let i = 0; i < list.length; i++) {
    const virtualPath = `${sourceLabel}#blood-snippet-${i + 1}.blood`;
    try {
      const parsed = parseBloodSpec(list[i], virtualPath, ROOT_DIR);
      if (!parsed.routes || parsed.routes.length === 0) {
        failures.push(`Snippet ${virtualPath} parsed with 0 routes`);
      } else {
        snippetsParsed++;
      }
    } catch (err) {
      failures.push(`Snippet ${virtualPath} failed parseBloodSpec: ${err.message}`);
    }
  }
}

const summary = {
  ok: failures.length === 0,
  directivesChecked: directives.length,
  bindingKindsChecked: bindingKinds.length + bindingAliases.length,
  devKeysChecked: devKeys.length,
  sdkHelpersChecked: sdkHelpers.length,
  staleChecksPassed: staleChecks.length,
  skillMdChars: skillMd.length,
  skillMdBudget: MAX_SKILL_CHARS,
  maxTopicChars,
  topicBudget: MAX_TOPIC_CHARS,
  topicChars,
  snippetsParsed,
  skillMdSynced: skillMdOnDisk === skillMd,
  installShSynced: installShOnDisk === installSh,
  llmsFullChars: llmsFull.length,
  llmsFullBytes: Buffer.byteLength(llmsFull, "utf8"),
  failures,
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(summary, null, 2));
} else if (summary.ok) {
  console.log(
    `zero-context eval: ok (${summary.directivesChecked} directives, ${summary.bindingKindsChecked} binding kinds/aliases, ${summary.devKeysChecked} dev keys, ${summary.sdkHelpersChecked} Blood SDK helpers, ${summary.staleChecksPassed} anti-staleness checks, ${summary.snippetsParsed} executable BloodSpec snippets parsed, SKILL.md=${summary.skillMdChars}c / maxTopic=${summary.maxTopicChars}c <= ${MAX_TOPIC_CHARS}c, SKILL.md & install.sh byte-identical)`
  );
} else {
  console.error("ZERO-CONTEXT EVAL FAILED:");
  for (const f of failures) {
    console.error(`  - ${f}`);
  }
}

process.exit(summary.ok ? 0 : 1);
