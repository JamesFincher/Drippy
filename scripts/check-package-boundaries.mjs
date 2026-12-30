#!/usr/bin/env node
/**
 * Fast (<50ms) package-boundary import gate for BloodWorker shipped files.
 *
 * Scans shipped source trees matching `package.json#files` (`bin/`, `cli/`, `runtime/`)
 * for:
 *   1. Static `import ... from "..."`, side-effect `import "..."`, or `export ... from "..."`
 *   2. Dynamic `import("...")` / `` import(`...`) ``
 *   that either:
 *   - Resolve into non-shipped repository directories (`tests/`, `examples/`, `bakeoff/`, `gauntlet/`)
 *   - Import a bare package listed only in `devDependencies` (not in `dependencies`)
 *
 * Zero-allocation comment- and string-aware scanner skips comments and plain
 * template/string literal text (e.g. codegen output templates) while still
 * scanning real JS/TS code inside `${...}` interpolations.
 *
 * Usage:
 *   node scripts/check-package-boundaries.mjs [--target <dir>] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SOURCE_EXT_RE = /\.(mjs|js|cjs|mts|ts|cts)$/;
const IGNORE_DIRS = new Set(["node_modules", ".git", "dist", ".drippy", ".wrangler"]);
const FORBIDDEN_DIRS = new Set(["tests", "examples", "bakeoff", "gauntlet"]);
const NON_PACKAGE_SCHEMES = ["node:", "data:", "http:", "https:", "cloudflare:", "file:"];
const IMPORT_HINT_RE = /\b(?:import|export)\b/;

function parseArgs(argv) {
  let target = null;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[++i];
      if (!next) throw new Error("--target requires a directory path");
      target = path.resolve(next);
    } else if (arg.startsWith("--target=")) {
      target = path.resolve(arg.slice("--target=".length));
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/check-package-boundaries.mjs [--target <dir>] [--json]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { target, json };
}

function collectFiles(entryPath, out) {
  if (!fs.existsSync(entryPath)) return;
  const st = fs.statSync(entryPath);
  if (st.isFile()) {
    if (SOURCE_EXT_RE.test(entryPath)) out.push(entryPath);
    return;
  }
  for (const entry of fs.readdirSync(entryPath, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(entryPath, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name)) {
      out.push(full);
    }
  }
}

function isIdentStartCode(c) {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36;
}

function isIdentPartCode(c) {
  return isIdentStartCode(c) || (c >= 48 && c <= 57);
}

function readStringLiteral(src, startIdx, quote) {
  const len = src.length;
  let i = startIdx + 1;
  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (c === quote) {
      return { value: src.slice(startIdx + 1, i), end: i + 1 };
    }
    i++;
  }
  return { value: src.slice(startIdx + 1, len), end: len };
}

function readStaticTemplateLiteral(src, startIdx) {
  const len = src.length;
  let i = startIdx + 1;
  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (c === 96 /* ` */) {
      return { value: src.slice(startIdx + 1, i), end: i + 1, hasInterp: false };
    }
    if (c === 36 /* $ */ && src.charCodeAt(i + 1) === 123 /* { */) {
      return { value: "", end: i + 2, hasInterp: true };
    }
    i++;
  }
  return { value: src.slice(startIdx + 1, len), end: len, hasInterp: false };
}

/**
 * Single-pass charCode scanner extracting static `import ... from "..."`,
 * side-effect `import "..."`, `export ... from "..."`, and dynamic `import("...")`
 * specifiers while skipping comments and plain string/template literal bodies
 * (still scanning `${...}` interpolations).
 */
function scanImportSpecifiers(src) {
  const specs = [];
  const len = src.length;
  let i = 0;
  let line = 1;
  let prevChar = 0; // last non-whitespace char code outside strings/comments
  const templateBraceStack = [];

  // Small state machine for active import/export statement
  // mode: 0 = idle, 1 = after `import`, 2 = scanning `import ... from`, 3 = scanning `export ... from`
  let mode = 0;
  let stmtLine = 1;
  let exportBraceDepth = 0;
  let sawFrom = false;
  let skipNextWordIsKeyword = false;

  const advanceLineCount = (from, to) => {
    for (let k = from; k < to; k++) {
      if (src.charCodeAt(k) === 10) line++;
    }
  };

  while (i < len) {
    const c = src.charCodeAt(i);

    // Fast whitespace skip
    if (c <= 32) {
      if (c === 10) line++;
      i++;
      continue;
    }

    // Comments
    if (c === 47 /* / */) {
      const n = src.charCodeAt(i + 1);
      if (n === 47 /* // */) {
        const nl = src.indexOf("\n", i + 2);
        if (nl === -1) break;
        line++;
        i = nl + 1;
        continue;
      }
      if (n === 42 /* /* */) {
        const close = src.indexOf("*/", i + 2);
        const end = close === -1 ? len : close + 2;
        advanceLineCount(i + 2, end);
        i = end;
        continue;
      }
      // Basic regex skip when `/` cannot be division
      if (
        prevChar === 0 ||
        prevChar === 40 /* ( */ ||
        prevChar === 44 /* , */ ||
        prevChar === 61 /* = */ ||
        prevChar === 58 /* : */ ||
        prevChar === 91 /* [ */ ||
        prevChar === 33 /* ! */ ||
        prevChar === 38 /* & */ ||
        prevChar === 124 /* | */ ||
        prevChar === 63 /* ? */ ||
        prevChar === 59 /* ; */ ||
        prevChar === 123 /* { */ ||
        prevChar === 125 /* } */
      ) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < len) {
          const rc = src.charCodeAt(j);
          if (rc === 10) break;
          if (rc === 92 /* \ */) {
            j += 2;
            continue;
          }
          if (rc === 91 /* [ */) inClass = true;
          else if (rc === 93 /* ] */) inClass = false;
          else if (rc === 47 /* / */ && !inClass) {
            j++;
            while (j < len && isIdentPartCode(src.charCodeAt(j))) j++;
            closed = true;
            break;
          }
          j++;
        }
        if (closed) {
          i = j;
          prevChar = 47;
          continue;
        }
      }
    }

    // String literals (' or ")
    if (c === 39 /* ' */ || c === 34 /* " */) {
      const strLine = line;
      const { value, end } = readStringLiteral(src, i, c);
      advanceLineCount(i + 1, end);
      if (mode === 1) {
        specs.push({ kind: "static-import", specifier: value, line: stmtLine });
        mode = 0;
      } else if (mode === 4 /* dynamic import( */) {
        specs.push({ kind: "dynamic-import", specifier: value, line: stmtLine });
        mode = 0;
      } else if (sawFrom && (mode === 2 || mode === 3)) {
        specs.push({
          kind: mode === 2 ? "static-import" : "re-export",
          specifier: value,
          line: stmtLine,
        });
        mode = 0;
        sawFrom = false;
      } else if (strLine !== line) {
        // multiline literal handled
      }
      i = end;
      prevChar = c;
      continue;
    }

    // Template literal (`...`)
    if (c === 96 /* ` */) {
      const { value, end, hasInterp } = readStaticTemplateLiteral(src, i);
      advanceLineCount(i + 1, end);
      if (hasInterp) {
        templateBraceStack.push(0);
        if (mode === 4) mode = 0;
        prevChar = 123;
      } else {
        if (mode === 4 /* dynamic import(`...`) */) {
          specs.push({ kind: "dynamic-import", specifier: value, line: stmtLine });
          mode = 0;
        }
        prevChar = 96;
      }
      i = end;
      continue;
    }

    // Track braces inside `${...}` template interpolations
    if (templateBraceStack.length > 0) {
      if (c === 123 /* { */) {
        templateBraceStack[templateBraceStack.length - 1]++;
      } else if (c === 125 /* } */) {
        if (templateBraceStack[templateBraceStack.length - 1] === 0) {
          templateBraceStack.pop();
          const { end, hasInterp } = readStaticTemplateLiteral(src, i);
          advanceLineCount(i + 1, end);
          if (hasInterp) {
            templateBraceStack.push(0);
            prevChar = 123;
          } else {
            prevChar = 125;
          }
          i = end;
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1]--;
      }
    }

    // Identifiers / keywords
    if (isIdentStartCode(c)) {
      const start = i;
      const wordLine = line;
      i++;
      while (i < len && isIdentPartCode(src.charCodeAt(i))) i++;
      const wordLen = i - start;

      if (prevChar !== 46 /* . */) {
        if (mode === 0) {
          if (wordLen === 6 && c === 105 /* i */ && src.slice(start, i) === "import") {
            mode = 1;
            stmtLine = wordLine;
            sawFrom = false;
          } else if (wordLen === 6 && c === 101 /* e */ && src.slice(start, i) === "export") {
            mode = 3;
            stmtLine = wordLine;
            exportBraceDepth = 0;
            sawFrom = false;
            skipNextWordIsKeyword = true;
          }
        } else if (mode === 1) {
          // `import foo from "..."` or `import type { ... } from "..."`
          if (wordLen === 4 && c === 102 /* f */ && src.slice(start, i) === "from") {
            mode = 2;
            sawFrom = true;
          } else {
            mode = 2;
            sawFrom = false;
          }
        } else if (mode === 2) {
          if (wordLen === 4 && c === 102 /* f */ && src.slice(start, i) === "from") {
            sawFrom = true;
          } else if (
            sawFrom ||
            (wordLen === 6 && (src.slice(start, i) === "import" || src.slice(start, i) === "export"))
          ) {
            sawFrom = false;
            if (src.slice(start, i) === "import") {
              mode = 1;
              stmtLine = wordLine;
            } else if (src.slice(start, i) === "export") {
              mode = 3;
              stmtLine = wordLine;
              exportBraceDepth = 0;
              skipNextWordIsKeyword = true;
            }
          }
        } else if (mode === 3) {
          if (skipNextWordIsKeyword) {
            skipNextWordIsKeyword = false;
            if (wordLen >= 3 && wordLen <= 9) {
              const w = src.slice(start, i);
              if (
                w === "default" ||
                w === "function" ||
                w === "async" ||
                w === "const" ||
                w === "let" ||
                w === "var" ||
                w === "class" ||
                w === "interface" ||
                w === "enum"
              ) {
                mode = 0;
              }
            }
          } else if (exportBraceDepth === 0 && wordLen === 4 && c === 102 /* f */ && src.slice(start, i) === "from") {
            sawFrom = true;
          } else if (sawFrom) {
            sawFrom = false;
          }
        } else if (mode === 4) {
          // Non-literal dynamic import(expr)
          mode = 0;
        }
      } else if (mode === 1 || mode === 4) {
        mode = 0;
      }

      prevChar = 97;
      continue;
    }

    // Punctuation updates state
    if (c === 40 /* ( */) {
      if (mode === 1) {
        mode = 4;
      } else if (mode === 4) {
        mode = 0;
      }
    } else if (c === 59 /* ; */) {
      mode = 0;
      sawFrom = false;
      exportBraceDepth = 0;
    } else if (c === 123 /* { */) {
      if (mode === 1) mode = 2;
      else if (mode === 3) {
        exportBraceDepth++;
        skipNextWordIsKeyword = false;
      }
    } else if (c === 125 /* } */) {
      if (mode === 3 && exportBraceDepth > 0) exportBraceDepth--;
    } else if (c === 42 /* * */) {
      if (mode === 1) mode = 2;
      else if (mode === 3) skipNextWordIsKeyword = false;
    } else if (mode === 4 && c !== 40) {
      mode = 0;
    } else if (mode === 1) {
      mode = 0;
    }

    prevChar = c;
    i++;
  }

  return specs;
}

function getPackageName(specifier) {
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0];
}

function isForbiddenRelativeTarget(specifier, filePath, rootDir) {
  const resolved = path.resolve(path.dirname(filePath), specifier);
  const relToRoot = path.relative(rootDir, resolved);
  const parts = relToRoot.split(path.sep);
  if (parts.length > 0 && FORBIDDEN_DIRS.has(parts[0])) {
    return parts[0];
  }
  // Also catch explicit relative escapes into forbidden directory names (e.g. `../../tests/foo.mjs` inside temp fixtures)
  if (relToRoot.startsWith("..")) {
    const specSegs = specifier.split(/[\\/]/);
    for (const seg of specSegs) {
      if (FORBIDDEN_DIRS.has(seg)) return seg;
    }
  }
  return null;
}

function loadPackageJson(targetDir) {
  const candidates = targetDir
    ? [path.join(targetDir, "package.json"), path.join(REPO_ROOT, "package.json")]
    : [path.join(REPO_ROOT, "package.json")];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    }
  }
  return {};
}

function main() {
  const startedMs = performance.now();
  const { target, json } = parseArgs(process.argv.slice(2));
  const pkg = loadPackageJson(target);
  const deps = new Set(Object.keys(pkg.dependencies || {}));
  const devDeps = new Set(Object.keys(pkg.devDependencies || {}));
  const scanRoot = target || REPO_ROOT;

  const files = [];
  if (target) {
    collectFiles(target, files);
  } else {
    const shippedEntries = Array.isArray(pkg.files) ? pkg.files : ["bin", "cli", "runtime"];
    for (const rel of shippedEntries) {
      collectFiles(path.join(REPO_ROOT, rel), files);
    }
  }

  const uniqueFiles = [...new Set(files)].sort();
  const findings = [];

  for (const filePath of uniqueFiles) {
    const src = fs.readFileSync(filePath, "utf8");
    if (!IMPORT_HINT_RE.test(src)) continue;
    const specs = scanImportSpecifiers(src);

    for (const { kind, specifier, line } of specs) {
      if (!specifier) continue;
      if (NON_PACKAGE_SCHEMES.some((s) => specifier.startsWith(s))) continue;

      const displayFile = (() => {
        const rel = path.relative(REPO_ROOT, filePath);
        return rel && !rel.startsWith("..") ? rel : filePath;
      })();

      if (specifier.startsWith(".") || specifier.startsWith("/")) {
        const forbiddenDir = isForbiddenRelativeTarget(specifier, filePath, scanRoot);
        if (forbiddenDir) {
          findings.push({
            file: displayFile,
            line,
            kind,
            rule: "forbidden-non-shipped-import",
            specifier,
            message: `${kind} resolves into non-shipped directory '${forbiddenDir}/': "${specifier}"`,
          });
        }
        continue;
      }

      const pkgName = getPackageName(specifier);
      if (devDeps.has(pkgName) && !deps.has(pkgName)) {
        findings.push({
          file: displayFile,
          line,
          kind,
          rule: "dev-dependency-import",
          specifier,
          message: `${kind} references devDependency-only package '${pkgName}' (move to dependencies if required at runtime)`,
        });
      }
    }
  }

  const elapsedMs = Math.round((performance.now() - startedMs) * 10) / 10;
  const result = {
    ok: findings.length === 0,
    filesScanned: uniqueFiles.length,
    findingCount: findings.length,
    elapsedMs,
    findings,
  };

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (findings.length === 0) {
    console.log(
      `PASS check-package-boundaries: 0 violations across ${uniqueFiles.length} shipped file(s) (${elapsedMs}ms)`
    );
  } else {
    for (const f of findings) {
      console.error(`${f.file}:${f.line} [${f.rule}] ${f.message}`);
    }
    console.error(
      `FAIL check-package-boundaries: ${findings.length} violation(s) across ${uniqueFiles.length} shipped file(s) (${elapsedMs}ms)`
    );
  }

  process.exitCode = findings.length === 0 ? 0 : 1;
}

main();
