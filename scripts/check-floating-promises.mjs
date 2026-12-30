#!/usr/bin/env node
/**
 * AST-based floating-Promise detector for BloodWorker CLI (`bin/**`, `cli/**`).
 *
 * Uses the TypeScript compiler API (`checkJs` + type checker) to catch unawaited
 * Promise-returning call expressions:
 *   - Bare expression statements (`asyncFn();`)
 *   - Promise calls used as truthiness conditions (`if (asyncFn())`, `while (...)`, `!asyncFn()`, ternary)
 *   - Promise calls passed to `JSON.stringify(...)` (directly or inside object/array literals)
 *   - Promise calls interpolated in template literals (`` `${asyncFn()}` ``)
 *
 * Intentionally allows:
 *   - Explicit `void promise`
 *   - `await promise`
 *   - `return promise` / assigned or captured promises
 *   - Chained `.then(...)`, `.catch(...)`, `.finally(...)`
 *
 * Usage:
 *   node scripts/check-floating-promises.mjs [--target <file-or-dir>] [--json]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SOURCE_EXT_RE = /\.(mjs|js|cjs|mts|ts)$/;
const DECL_EXT_RE = /\.d\.(ts|mts|cts)$/;
const IGNORE_DIRS = new Set(["node_modules", ".git", "dist", ".drippy", ".wrangler"]);

function parseArgs(argv) {
  const targets = [];
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--target") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--target requires a file or directory path");
      }
      targets.push(path.resolve(next));
    } else if (arg.startsWith("--target=")) {
      targets.push(path.resolve(arg.slice("--target=".length)));
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/check-floating-promises.mjs [--target <file-or-dir>] [--json]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { targets, json };
}

function collectFilesFromTarget(targetPath, out) {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Target does not exist: ${targetPath}`);
  }
  const st = fs.statSync(targetPath);
  if (st.isFile()) {
    if (SOURCE_EXT_RE.test(targetPath) && !DECL_EXT_RE.test(targetPath)) {
      out.push(targetPath);
    }
    return;
  }
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      collectFilesFromTarget(full, out);
    } else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name) && !DECL_EXT_RE.test(entry.name)) {
      out.push(full);
    }
  }
}

function loadProgramConfig(targets) {
  const baseOptions = {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    strictNullChecks: true,
    noImplicitReturns: true,
    skipLibCheck: true,
    maxNodeModuleJsDepth: 0,
  };

  if (targets.length > 0) {
    const fileNames = [];
    for (const t of targets) collectFilesFromTarget(t, fileNames);
    return {
      options: baseOptions,
      fileNames: [...new Set(fileNames)].sort(),
    };
  }

  const tsconfigPath = path.join(REPO_ROOT, "tsconfig.cli.json");
  if (fs.existsSync(tsconfigPath)) {
    const raw = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (raw.error) {
      throw new Error(ts.flattenDiagnosticMessageText(raw.error.messageText, "\n"));
    }
    const parsed = ts.parseJsonConfigFileContent(raw.config, ts.sys, REPO_ROOT);
    const fileNames = parsed.fileNames.filter((f) => !DECL_EXT_RE.test(f)).sort();
    return {
      options: { ...baseOptions, ...parsed.options, noEmit: true },
      fileNames,
    };
  }

  const fileNames = [];
  for (const dir of ["bin", "cli"]) {
    const full = path.join(REPO_ROOT, dir);
    if (fs.existsSync(full)) collectFilesFromTarget(full, fileNames);
  }
  return {
    options: baseOptions,
    fileNames: [...new Set(fileNames)].sort(),
  };
}

function unwrapExpr(node) {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isChainedPromiseHandler(callExpr) {
  const callee = unwrapExpr(callExpr.expression);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const name = callee.name.text;
  return name === "then" || name === "catch" || name === "finally";
}

function isPromiseType(checker, type, location, seen = new Set()) {
  if (!type || seen.has(type)) return false;
  seen.add(type);

  const flags = type.flags;
  if (
    flags & ts.TypeFlags.Any ||
    flags & ts.TypeFlags.Unknown ||
    flags & ts.TypeFlags.Never ||
    flags & ts.TypeFlags.Void ||
    flags & ts.TypeFlags.Undefined ||
    flags & ts.TypeFlags.Null ||
    flags & ts.TypeFlags.Primitive
  ) {
    return false;
  }

  if (type.isUnion()) {
    return type.types.some((member) => isPromiseType(checker, member, location, seen));
  }

  if (type.isIntersection()) {
    return type.types.some((member) => isPromiseType(checker, member, location, seen));
  }

  const symName = type.symbol?.getName();
  const aliasName = type.aliasSymbol?.getName();
  if (symName === "Promise" || aliasName === "Promise" || symName === "PromiseLike") {
    return true;
  }

  const thenProp = type.getProperty("then");
  if (thenProp) {
    const thenType = checker.getTypeOfSymbolAtLocation(thenProp, location);
    if (thenType.getCallSignatures().length > 0) {
      return true;
    }
  }

  return false;
}

function isAsyncDeclaration(decl) {
  if (!decl) return false;
  if (
    ts.isFunctionDeclaration(decl) ||
    ts.isFunctionExpression(decl) ||
    ts.isArrowFunction(decl) ||
    ts.isMethodDeclaration(decl)
  ) {
    const mods = ts.canHaveModifiers(decl) ? ts.getModifiers(decl) : undefined;
    if (mods?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
      return true;
    }
  }
  if (ts.isVariableDeclaration(decl) && decl.initializer) {
    return isAsyncDeclaration(unwrapExpr(decl.initializer));
  }
  return false;
}

function isPromiseReturningCall(checker, expr) {
  const node = unwrapExpr(expr);
  if (!ts.isCallExpression(node)) return false;

  // Check TypeScript inferred/declared return type first
  const type = checker.getTypeAtLocation(node);
  if (isPromiseType(checker, type, node)) {
    return true;
  }

  // Direct symbol fallback for JS `async` functions whose inferred return type may be widened
  const callee = unwrapExpr(node.expression);
  const sym = checker.getSymbolAtLocation(callee);
  const decls = sym?.declarations || [];
  if (decls.some((d) => isAsyncDeclaration(d))) {
    return true;
  }

  // Unwrap resolved signature declaration
  const sig = checker.getResolvedSignature(node);
  if (sig?.declaration && isAsyncDeclaration(sig.declaration)) {
    return true;
  }

  return false;
}

function isJsonStringifyCall(callExpr) {
  const callee = unwrapExpr(callExpr.expression);
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === "JSON" &&
    callee.name.text === "stringify"
  );
}

function recordFinding(findings, sf, node, kind, message) {
  const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const rawRel = path.relative(REPO_ROOT, sf.fileName);
  const file = rawRel && !rawRel.startsWith("..") ? rawRel : sf.fileName;
  const snippet = node.getText(sf).replace(/\s+/g, " ").trim().slice(0, 120);
  findings.push({
    file,
    line: pos.line + 1,
    column: pos.character + 1,
    kind,
    message,
    snippet,
  });
}

function checkConditionExpr(checker, sf, expr, findings) {
  const node = unwrapExpr(expr);
  if (ts.isAwaitExpression(node)) return;
  if (ts.isCallExpression(node) && isPromiseReturningCall(checker, node)) {
    recordFinding(
      findings,
      sf,
      node,
      "promise-in-condition",
      "Promise-returning call used directly as a boolean condition (always truthy); await it first"
    );
    return;
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    checkConditionExpr(checker, sf, node.operand, findings);
    return;
  }
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    checkConditionExpr(checker, sf, node.left, findings);
    checkConditionExpr(checker, sf, node.right, findings);
  }
}

function checkJsonStringifyArg(checker, sf, expr, findings, depth = 0) {
  if (depth > 3) return;
  const node = unwrapExpr(expr);
  if (ts.isAwaitExpression(node)) return;
  if (ts.isCallExpression(node) && isPromiseReturningCall(checker, node)) {
    recordFinding(
      findings,
      sf,
      node,
      "promise-in-json-stringify",
      "Unawaited Promise passed to JSON.stringify(...) (serializes as '{}'); await it first"
    );
    return;
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const prop of node.properties) {
      if (ts.isPropertyAssignment(prop)) {
        checkJsonStringifyArg(checker, sf, prop.initializer, findings, depth + 1);
      } else if (ts.isSpreadAssignment(prop)) {
        checkJsonStringifyArg(checker, sf, prop.expression, findings, depth + 1);
      }
    }
    return;
  }
  if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) {
      if (ts.isSpreadElement(el)) {
        checkJsonStringifyArg(checker, sf, el.expression, findings, depth + 1);
      } else {
        checkJsonStringifyArg(checker, sf, el, findings, depth + 1);
      }
    }
  }
}

function scanSourceFile(checker, sf, findings) {
  function visit(node) {
    // 1. Bare ExpressionStatement
    if (ts.isExpressionStatement(node)) {
      const expr = unwrapExpr(node.expression);
      if (
        !ts.isVoidExpression(expr) &&
        !ts.isAwaitExpression(expr) &&
        ts.isCallExpression(expr) &&
        !isChainedPromiseHandler(expr) &&
        isPromiseReturningCall(checker, expr)
      ) {
        recordFinding(
          findings,
          sf,
          expr,
          "floating-expression-statement",
          "Unawaited Promise-returning call in expression statement; await it, return it, attach .catch/.then/.finally, or prefix with `void`"
        );
      }
    }

    // 2. Boolean condition positions
    if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)) {
      checkConditionExpr(checker, sf, node.expression, findings);
    } else if (ts.isForStatement(node) && node.condition) {
      checkConditionExpr(checker, sf, node.condition, findings);
    } else if (ts.isConditionalExpression(node)) {
      checkConditionExpr(checker, sf, node.condition, findings);
    } else if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      // Avoid double-reporting when already visited directly under if/while/etc.
      const parent = node.parent;
      const underConditionParent =
        parent &&
        (ts.isIfStatement(parent) ||
          ts.isWhileStatement(parent) ||
          ts.isDoStatement(parent) ||
          (ts.isForStatement(parent) && parent.condition === node) ||
          (ts.isConditionalExpression(parent) && parent.condition === node) ||
          (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) ||
          (ts.isBinaryExpression(parent) &&
            (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
              parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)));
      if (!underConditionParent) {
        checkConditionExpr(checker, sf, node.operand, findings);
      }
    }

    // 3. JSON.stringify(asyncFn())
    if (ts.isCallExpression(node) && isJsonStringifyCall(node) && node.arguments.length > 0) {
      checkJsonStringifyArg(checker, sf, node.arguments[0], findings);
    }

    // 4. Template literal interpolation `${asyncFn()}`
    if (ts.isTemplateSpan(node)) {
      const expr = unwrapExpr(node.expression);
      if (ts.isCallExpression(expr) && isPromiseReturningCall(checker, expr)) {
        recordFinding(
          findings,
          sf,
          expr,
          "promise-in-template",
          "Unawaited Promise interpolated in template literal (formats as '[object Promise]'); await it first"
        );
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
}

function main() {
  const startedMs = performance.now();
  const { targets, json } = parseArgs(process.argv.slice(2));
  const { options, fileNames } = loadProgramConfig(targets);

  const targetSet = new Set(fileNames.map((f) => path.resolve(f)));
  const program = ts.createProgram({ rootNames: fileNames, options });
  const checker = program.getTypeChecker();

  const findings = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    if (!targetSet.has(path.resolve(sf.fileName))) continue;
    scanSourceFile(checker, sf, findings);
  }

  const elapsedMs = Math.round((performance.now() - startedMs) * 10) / 10;
  const result = {
    ok: findings.length === 0,
    filesScanned: fileNames.length,
    findingCount: findings.length,
    elapsedMs,
    findings,
  };

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (findings.length === 0) {
    console.log(`PASS check-floating-promises: 0 findings across ${fileNames.length} file(s) (${elapsedMs}ms)`);
  } else {
    for (const f of findings) {
      console.error(`${f.file}:${f.line}:${f.column} [${f.kind}] ${f.message}\n  > ${f.snippet}`);
    }
    console.error(
      `FAIL check-floating-promises: ${findings.length} finding(s) across ${fileNames.length} file(s) (${elapsedMs}ms)`
    );
  }

  process.exitCode = findings.length === 0 ? 0 : 1;
}

main();
