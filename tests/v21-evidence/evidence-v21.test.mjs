import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { compileDesignIr } from "../../cli/design/ir.mjs";
import { writeDesignLock } from "../../cli/design/lock.mjs";
import { checkReleasePreflight, createRecordingDeployAdapter } from "../../cli/evidence/preflight.mjs";
import {
  computeKeyIdFromPublicKey,
  EVIDENCE_SIGNATURE_INVALID,
  getOrCreateSigningKeyPair,
  signEvidenceRecord,
  verifyEvidenceSignature,
} from "../../cli/evidence/signing.mjs";
import {
  beginVerificationRun,
  computeCandidateInventory,
  EVIDENCE_LOCK_TIMEOUT,
  evaluateGates,
  finalizeVerificationRun,
  loadCurrentDecision,
  loadRunEvidence,
  redactSecrets,
  withFileLock,
} from "../../cli/evidence/store.mjs";

const STORE_URL = new URL("../../cli/evidence/store.mjs", import.meta.url).href;

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFixtureProject({ lockStatus = "approved", profile = null } = {}) {
  const dir = makeTempDir("bw-v21-evd-");
  fs.mkdirSync(path.join(dir, ".bloodworker"), { recursive: true });
  fs.mkdirSync(path.join(dir, "contracts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });

  const profileAttr = profile ? ` profile="${profile}"` : "";
  fs.writeFileSync(
    path.join(dir, "service.blood"),
    `namespace demo\n// @bloodworker.service name="demo" version="1.0.0"${profileAttr}\n// @bloodworker.route GET /health\npub fn health(ctx: BwCtx) -> BwResp { BwResp { status: 200, body: "{}" } }\n`,
    "utf8"
  );

  if (profile === "verified") {
    let ir = null;
    try {
      ir = compileDesignIr(dir);
    } catch (err) {
      if (err?.code !== "DESIGN_IR_SCHEMA_INVALID") throw err;
    }
    writeDesignLock(dir, {
      schemaVersion: "1.0.0",
      status: lockStatus,
      designDigest: ir ? ir.designDigest : "a".repeat(64),
      obligations: ir ? ir.obligations : [],
      approvalHistory: lockStatus === "approved" ? [{ actor: "reviewer", at: "2026-01-01T00:00:00Z" }] : [],
    });
  } else {
    fs.writeFileSync(
      path.join(dir, ".bloodworker", "design.lock"),
      JSON.stringify({ schemaVersion: "1.0.0", status: lockStatus, service: "demo" }, null, 2) + "\n",
      "utf8"
    );
  }

  fs.writeFileSync(path.join(dir, "dist", "worker.mjs"), "export default { fetch() { return new Response('ok'); } };\n", "utf8");
  fs.writeFileSync(path.join(dir, "contracts", "openapi.json"), '{"openapi":"3.1.0"}\n', "utf8");
  return dir;
}

function passingGates(overrides = {}) {
  return {
    G0: "PASS",
    G1: "PASS",
    G2: "PASS",
    G3: "PASS",
    G4: { status: "NOT_APPLICABLE", reviewed: true },
    G5: { status: "NOT_APPLICABLE", reviewed: true },
    G6: "PASS",
    G7: "SKIP",
    G8: "SKIP",
    ...overrides,
  };
}

function runChildBeginVerification(rootDir, trustDir, idx) {
  return new Promise((resolve, reject) => {
    const script = `
      import { beginVerificationRun } from ${JSON.stringify(STORE_URL)};
      const run = beginVerificationRun(process.env.TEST_ROOT, { worker: process.env.TEST_IDX });
      process.stdout.write(JSON.stringify({ runId: run.runId, sequence: run.sequence }));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        ...process.env,
        TEST_ROOT: rootDir,
        TEST_IDX: String(idx),
        BLOODWORKER_TRUST_DIR: trustDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`child ${idx} exited ${code}: ${stderr}`));
      } else {
        resolve(JSON.parse(stdout));
      }
    });
  });
}

describe("v2.1 HF-14a: cross-process exclusive lockfile", () => {
  it("8 concurrent child-process beginVerificationRun calls receive strictly unique sequences 1..8", async () => {
    const rootDir = createFixtureProject();
    const trustDir = makeTempDir("bw-v21-trust-");
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, idx) => runChildBeginVerification(rootDir, trustDir, idx))
      );
      const seqs = results.map((r) => r.sequence).sort((a, b) => a - b);
      assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7, 8]);

      const runIds = new Set(results.map((r) => r.runId));
      assert.equal(runIds.size, 8);

      const seqFile = JSON.parse(fs.readFileSync(path.join(rootDir, ".bw", "run-seq.json"), "utf8"));
      assert.equal(seqFile.seq, 8);

      assert.equal(fs.existsSync(path.join(rootDir, ".bw", "run-seq.lock")), false);
      assert.equal(fs.existsSync(path.join(rootDir, ".bw", "current-decision.lock")), false);

      const current = loadCurrentDecision(rootDir);
      assert.equal(current.sequence, 8);
      assert.equal(verifyEvidenceSignature(current, { rootDir, trustDir }).ok, true);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(trustDir, { recursive: true, force: true });
    }
  });

  it("throws typed EVIDENCE_LOCK_TIMEOUT when lock is held by a live PID past timeoutMs", () => {
    const dir = makeTempDir("bw-v21-lock-");
    try {
      const lockPath = path.join(dir, "test.lock");
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), nonce: "held" }));

      let caught = null;
      try {
        withFileLock(lockPath, () => "unreachable", { timeoutMs: 120, staleMs: 30000 });
      } catch (err) {
        caught = err;
      }
      assert.ok(caught, "expected lock timeout error");
      assert.equal(caught.code, EVIDENCE_LOCK_TIMEOUT);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reclaims stale dead-PID lockfile and stale age lockfile automatically", () => {
    const dir = makeTempDir("bw-v21-stale-");
    try {
      const lockPath = path.join(dir, "stale.lock");

      // Dead PID (guaranteed nonexistent on POSIX)
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, createdAtMs: Date.now(), nonce: "dead" }));
      const deadRes = withFileLock(lockPath, () => "reclaimed-dead", { timeoutMs: 500, staleMs: 30000 });
      assert.equal(deadRes, "reclaimed-dead");
      assert.equal(fs.existsSync(lockPath), false);

      // Live PID but age > staleMs
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAtMs: Date.now() - 60000, nonce: "old" }));
      const ageRes = withFileLock(lockPath, () => "reclaimed-old", { timeoutMs: 500, staleMs: 100 });
      assert.equal(ageRes, "reclaimed-old");
      assert.equal(fs.existsSync(lockPath), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("v2.1 HF-14b: out-of-workspace Ed25519 signed evidence", () => {
  it("auto-generates 0600/0644 Ed25519 keypair with sha256(spkiDer).slice(0,16) keyId and signs evidence + decision", () => {
    const rootDir = createFixtureProject();
    const trustDir = makeTempDir("bw-v21-trust-");
    const prevTrust = process.env.BLOODWORKER_TRUST_DIR;
    process.env.BLOODWORKER_TRUST_DIR = trustDir;
    try {
      const kp = getOrCreateSigningKeyPair({ rootDir, trustDir });
      const privStat = fs.statSync(kp.privPath);
      const pubStat = fs.statSync(kp.pubPath);
      assert.equal(privStat.mode & 0o777, 0o600);
      assert.equal(pubStat.mode & 0o777, 0o644);
      assert.equal(kp.keyId, computeKeyIdFromPublicKey(kp.publicKey));
      assert.match(kp.keyId, /^[0-9a-f]{16}$/);

      const inv = computeCandidateInventory(rootDir);
      const runCtx = beginVerificationRun(rootDir, { trigger: "sig-test" });
      const finalized = finalizeVerificationRun(runCtx, {
        inventory: inv,
        gateResults: passingGates(),
        obligations: [],
        expectedObligationIds: [],
        lockStatus: "approved",
      });

      assert.equal(finalized.evidence.signature.alg, "ed25519");
      assert.equal(finalized.evidence.signature.keyId, kp.keyId);
      assert.equal(verifyEvidenceSignature(finalized.evidence, { rootDir, trustDir }).ok, true);

      const current = loadCurrentDecision(rootDir);
      assert.equal(current.signature.alg, "ed25519");
      assert.equal(current.signature.keyId, kp.keyId);
      assert.equal(verifyEvidenceSignature(current, { rootDir, trustDir }).ok, true);
    } finally {
      if (prevTrust === undefined) delete process.env.BLOODWORKER_TRUST_DIR;
      else process.env.BLOODWORKER_TRUST_DIR = prevTrust;
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(trustDir, { recursive: true, force: true });
    }
  });

  it("flipping gates.G3.status from FAIL to PASS fails preflight with EVIDENCE_SIGNATURE_INVALID and 0 adapter calls", async () => {
    const rootDir = createFixtureProject();
    const trustDir = makeTempDir("bw-v21-trust-");
    const prevTrust = process.env.BLOODWORKER_TRUST_DIR;
    process.env.BLOODWORKER_TRUST_DIR = trustDir;
    try {
      const inv = computeCandidateInventory(rootDir);
      const runCtx = beginVerificationRun(rootDir, { trigger: "tamper-test" });
      const { evidencePath } = finalizeVerificationRun(runCtx, {
        inventory: inv,
        gateResults: passingGates({ G3: "FAIL" }),
        obligations: [],
        expectedObligationIds: [],
        lockStatus: "approved",
      });

      // Attacker mutates evidence.json on disk to flip G3 FAIL -> PASS and status FAIL -> PASS
      const tampered = JSON.parse(fs.readFileSync(evidencePath, "utf8"));
      tampered.gates.G3.status = "PASS";
      tampered.status = "PASS";
      tampered.releaseDecision = "PASS";
      tampered.exitCode = 0;
      tampered.localCandidate = true;
      tampered.reasons = [];
      fs.writeFileSync(evidencePath, JSON.stringify(tampered, null, 2) + "\n", "utf8");

      const adapter = createRecordingDeployAdapter();
      const res = await checkReleasePreflight({ rootDir, target: "local", deployAdapter: adapter, trustDir });
      assert.equal(res.ok, false);
      assert.equal(res.code, EVIDENCE_SIGNATURE_INVALID);
      assert.ok(res.reasons.some((r) => r.includes(EVIDENCE_SIGNATURE_INVALID)));
      assert.equal(adapter.calls.length, 0);
    } finally {
      if (prevTrust === undefined) delete process.env.BLOODWORKER_TRUST_DIR;
      else process.env.BLOODWORKER_TRUST_DIR = prevTrust;
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(trustDir, { recursive: true, force: true });
    }
  });

  it("rejects private key / trust dir inside candidate repo root (direct and symlink) with EVIDENCE_SIGNATURE_INVALID", async () => {
    const rootDir = createFixtureProject();
    const realTrustDir = makeTempDir("bw-v21-trust-");
    const inRepoTrustDir = path.join(rootDir, ".bw", "keys");
    const prevTrust = process.env.BLOODWORKER_TRUST_DIR;
    try {
      // Direct in-repo trust dir rejected on signing
      process.env.BLOODWORKER_TRUST_DIR = inRepoTrustDir;
      assert.throws(
        () => getOrCreateSigningKeyPair({ rootDir }),
        (err) => err && err.code === EVIDENCE_SIGNATURE_INVALID
      );

      // Direct in-repo trust dir rejected on verification
      const vRes = verifyEvidenceSignature({ status: "PASS", signature: { alg: "ed25519", keyId: "0".repeat(16), value: "AAAA" } }, { rootDir, trustDir: inRepoTrustDir });
      assert.equal(vRes.ok, false);
      assert.equal(vRes.code, EVIDENCE_SIGNATURE_INVALID);

      // Symlink from outside pointing into repo root rejected too
      const symlinkTrust = path.join(os.tmpdir(), `bw-v21-sym-${crypto.randomBytes(4).toString("hex")}`);
      fs.mkdirSync(inRepoTrustDir, { recursive: true });
      fs.symlinkSync(inRepoTrustDir, symlinkTrust);
      try {
        assert.throws(
          () => getOrCreateSigningKeyPair({ rootDir, trustDir: symlinkTrust }),
          (err) => err && err.code === EVIDENCE_SIGNATURE_INVALID
        );
      } finally {
        fs.rmSync(symlinkTrust, { force: true });
      }

      // Sign with attacker key placed inside repo root, verify against out-of-repo trustDir -> rejected
      process.env.BLOODWORKER_TRUST_DIR = realTrustDir;
      const inv = computeCandidateInventory(rootDir);
      const runCtx = beginVerificationRun(rootDir, { trigger: "attacker-key" });
      const { evidencePath } = finalizeVerificationRun(runCtx, {
        inventory: inv,
        gateResults: passingGates(),
        obligations: [],
        expectedObligationIds: [],
        lockStatus: "approved",
      });
      const attackerPair = crypto.generateKeyPairSync("ed25519");
      fs.writeFileSync(path.join(inRepoTrustDir, "attacker.pem"), attackerPair.privateKey.export({ type: "pkcs8", format: "pem" }));
      const forged = signEvidenceRecord(loadRunEvidence(rootDir, runCtx.runId), {
        privateKey: attackerPair.privateKey,
      });
      fs.writeFileSync(evidencePath, JSON.stringify(forged, null, 2) + "\n", "utf8");

      const adapter = createRecordingDeployAdapter();
      const pf = await checkReleasePreflight({ rootDir, target: "local", deployAdapter: adapter, trustDir: realTrustDir });
      assert.equal(pf.ok, false);
      assert.equal(pf.code, EVIDENCE_SIGNATURE_INVALID);
      assert.ok(pf.reasons.some((r) => r.includes("UNTRUSTED_KEY_ID")));
      assert.equal(adapter.calls.length, 0);
    } finally {
      if (prevTrust === undefined) delete process.env.BLOODWORKER_TRUST_DIR;
      else process.env.BLOODWORKER_TRUST_DIR = prevTrust;
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(realTrustDir, { recursive: true, force: true });
    }
  });

  it("enforces signature on local/staging/production and forces localCandidate=false under unsignedDev: true", async () => {
    const rootDir = createFixtureProject();
    const trustDir = makeTempDir("bw-v21-trust-");
    const prevTrust = process.env.BLOODWORKER_TRUST_DIR;
    process.env.BLOODWORKER_TRUST_DIR = trustDir;
    try {
      const inv = computeCandidateInventory(rootDir);
      const runCtx = beginVerificationRun(rootDir, { trigger: "unsigned-dev" });
      const { evidencePath } = finalizeVerificationRun(runCtx, {
        inventory: inv,
        gateResults: passingGates({ G7: "PASS", G8: "PASS" }),
        obligations: [],
        expectedObligationIds: [],
        lockStatus: "approved",
      });

      // Strip signatures from both files
      const evd = JSON.parse(fs.readFileSync(evidencePath, "utf8"));
      delete evd.signature;
      fs.writeFileSync(evidencePath, JSON.stringify(evd, null, 2) + "\n", "utf8");
      const decPath = path.join(rootDir, ".bw", "current-decision.json");
      const dec = JSON.parse(fs.readFileSync(decPath, "utf8"));
      delete dec.signature;
      fs.writeFileSync(decPath, JSON.stringify(dec, null, 2) + "\n", "utf8");

      const adapter = createRecordingDeployAdapter();
      for (const target of ["local", "staging", "production"]) {
        const res = await checkReleasePreflight({ rootDir, target, deployAdapter: adapter, trustDir });
        assert.equal(res.ok, false);
        assert.equal(res.code, EVIDENCE_SIGNATURE_INVALID);
      }
      assert.equal(adapter.calls.length, 0);

      // Explicit unsignedDev: true allows local check only with localCandidate forced false
      const devLocal = await checkReleasePreflight({ rootDir, target: "local", unsignedDev: true, trustDir });
      assert.equal(devLocal.ok, true);
      assert.equal(devLocal.localCandidate, false);
      assert.equal(devLocal.unsignedDev, true);

      // Still rejects staging & production even with unsignedDev: true
      const devStaging = await checkReleasePreflight({ rootDir, target: "staging", unsignedDev: true, trustDir });
      assert.equal(devStaging.ok, false);
      assert.equal(devStaging.localCandidate, false);
      const devProd = await checkReleasePreflight({ rootDir, target: "production", unsignedDev: true, trustDir });
      assert.equal(devProd.ok, false);
      assert.equal(devProd.localCandidate, false);
    } finally {
      if (prevTrust === undefined) delete process.env.BLOODWORKER_TRUST_DIR;
      else process.env.BLOODWORKER_TRUST_DIR = prevTrust;
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(trustDir, { recursive: true, force: true });
    }
  });
});

describe("v2.1 Round 1 Anchor #1, #3, #7 fixes", () => {
  it("inventories and detects tampering across buildOutputs.artifacts, .bw outputs, ext/*.ts, services/*/ext/*, src/**/*.blood, scenarios.mjs, fabric.e2e.mjs, and @bloodworker.design_ref", async () => {
    const rootDir = createFixtureProject();
    const trustDir = makeTempDir("bw-v21-trust-");
    const prevTrust = process.env.BLOODWORKER_TRUST_DIR;
    process.env.BLOODWORKER_TRUST_DIR = trustDir;
    try {
      // Populate all watched locations
      fs.mkdirSync(path.join(rootDir, ".bw", "out", "contracts"), { recursive: true });
      fs.mkdirSync(path.join(rootDir, "ext"), { recursive: true });
      fs.mkdirSync(path.join(rootDir, "services", "billing", "ext"), { recursive: true });
      fs.mkdirSync(path.join(rootDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(rootDir, "custom"), { recursive: true });

      const explicitFile = path.join(rootDir, "custom", "bundle.bin");
      fs.writeFileSync(explicitFile, "bundle-v1");
      fs.writeFileSync(path.join(rootDir, ".bw", "out", "worker.ts"), "export default {};\n");
      fs.writeFileSync(path.join(rootDir, ".bw", "out", "wrangler.prod.jsonc"), "{}\n");
      fs.writeFileSync(path.join(rootDir, ".bw", "out", "contracts", "openapi.json"), "{}\n");
      fs.writeFileSync(path.join(rootDir, "ext", "hook.ts"), "export const ok = true;\n");
      fs.writeFileSync(path.join(rootDir, "services", "billing", "ext", "stripe.js"), "export const s = 1;\n");
      fs.writeFileSync(path.join(rootDir, "src", "helpers.blood"), "pub fn helper() -> i32 { 1 }\n");
      fs.writeFileSync(path.join(rootDir, "scenarios.mjs"), "export default [];\n");
      fs.writeFileSync(path.join(rootDir, "fabric.e2e.mjs"), "export default {};\n");
      fs.writeFileSync(path.join(rootDir, "design-ref.json"), '{"title":"demo"}\n');
      fs.writeFileSync(
        path.join(rootDir, "service.blood"),
        'namespace demo\n// @bloodworker.service name="demo" version="1.0.0"\n// @bloodworker.design_ref path="./design-ref.json"\n// @bloodworker.route GET /health\npub fn health(ctx: BwCtx) -> BwResp { BwResp { status: 200, body: "{}" } }\n'
      );

      const inv = computeCandidateInventory(rootDir, { artifacts: [explicitFile] });
      for (const expectedRel of [
        "custom/bundle.bin",
        ".bw/out/worker.ts",
        ".bw/out/wrangler.prod.jsonc",
        ".bw/out/contracts/openapi.json",
        "ext/hook.ts",
        "services/billing/ext/stripe.js",
        "src/helpers.blood",
        "scenarios.mjs",
        "fabric.e2e.mjs",
        "design-ref.json",
      ]) {
        assert.ok(inv.artifacts[expectedRel], `missing expected artifact: ${expectedRel}`);
      }

      const runCtx = beginVerificationRun(rootDir, { trigger: "inventory-test" });
      finalizeVerificationRun(runCtx, {
        inventory: inv,
        gateResults: passingGates(),
        obligations: [],
        expectedObligationIds: [],
        lockStatus: "approved",
      });

      // Clean preflight passes
      const okRes = await checkReleasePreflight({ rootDir, target: "local", trustDir });
      assert.equal(okRes.ok, true);

      // Tamper with ext/hook.ts -> rejected
      fs.writeFileSync(path.join(rootDir, "ext", "hook.ts"), "export const ok = false; // tamper\n");
      const tamperExt = await checkReleasePreflight({ rootDir, target: "local", trustDir });
      assert.equal(tamperExt.ok, false);
      assert.ok(tamperExt.reasons.some((r) => r.includes("ARTIFACT_SHA256_MISMATCH:ext/hook.ts")));

      // Restore ext/hook.ts, tamper with explicit buildOutputs.artifacts file -> rejected
      fs.writeFileSync(path.join(rootDir, "ext", "hook.ts"), "export const ok = true;\n");
      fs.writeFileSync(explicitFile, "bundle-v2");
      const tamperArt = await checkReleasePreflight({ rootDir, target: "local", trustDir });
      assert.equal(tamperArt.ok, false);
      assert.ok(tamperArt.reasons.some((r) => r.includes("ARTIFACT_SHA256_MISMATCH:custom/bundle.bin")));
    } finally {
      if (prevTrust === undefined) delete process.env.BLOODWORKER_TRUST_DIR;
      else process.env.BLOODWORKER_TRUST_DIR = prevTrust;
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(trustDir, { recursive: true, force: true });
    }
  });

  it("redacts expanded secret key names, JSON secret values, and drpc1 tokens", () => {
    const sample = {
      BLOODWORKER_API_KEYS: "k1,k2",
      BLOODWORKER_API_KEYS: "bk1,bk2",
      accessToken: "acc_12345",
      refreshToken: "ref_67890",
      rpcSecret: "rpc_sec_111",
      approvalSecret: "app_sec_222",
      dbPassword: "db_pass_333",
      secrets: { a: "b" },
      tokens: ["t1"],
      token_budget: 1024,
      note: 'payload {"token":"json_tok_val","password":"json_pw_val","secret":"json_sec_val"} token=drpc1.payload123.sig456',
    };

    const redacted = redactSecrets(sample);
    for (const k of [
      "BLOODWORKER_API_KEYS",
      "accessToken",
      "refreshToken",
      "rpcSecret",
      "approvalSecret",
      "dbPassword",
      "secrets",
      "tokens",
    ]) {
      assert.equal(redacted[k], "[REDACTED]", `expected ${k} to be redacted`);
    }
    assert.equal(redacted.token_budget, 1024, "allowlisted token_budget must remain visible");
    assert.equal(redacted.note.includes("json_tok_val"), false);
    assert.equal(redacted.note.includes("json_pw_val"), false);
    assert.equal(redacted.note.includes("json_sec_val"), false);
    assert.equal(redacted.note.includes("drpc1.payload123.sig456"), false);
    assert.ok(redacted.note.includes("[REDACTED_DRPC_TOKEN]"));
  });

  it("allows G5: NOT_APPLICABLE only when expectedObligationIds is empty", () => {
    const okEval = evaluateGates({
      gateResults: passingGates(),
      obligations: [],
      expectedObligationIds: [],
      lockStatus: "approved",
    });
    assert.equal(okEval.localCandidate, true);
    assert.equal(okEval.status, "PASS");

    const blockedEval = evaluateGates({
      gateResults: passingGates(),
      obligations: [{ id: "OBL-1", status: "PASS", digest: "sha256:abc" }],
      expectedObligationIds: ["OBL-1"],
      lockStatus: "approved",
    });
    assert.equal(blockedEval.localCandidate, false);
    assert.ok(blockedEval.blockReasons.some((r) => r.includes("GATE_INCOMPLETE:G5:NOT_APPLICABLE")));
  });

  it("re-verifies structured design.lock against compileDesignIr with requireApproved=true during preflight", async () => {
    const rootDir = createFixtureProject({ lockStatus: "approved", profile: "verified" });
    const trustDir = makeTempDir("bw-v21-trust-");
    const prevTrust = process.env.BLOODWORKER_TRUST_DIR;
    process.env.BLOODWORKER_TRUST_DIR = trustDir;
    try {
      const inv = computeCandidateInventory(rootDir);
      const runCtx = beginVerificationRun(rootDir, { trigger: "verified-lock" });
      finalizeVerificationRun(runCtx, {
        inventory: inv,
        gateResults: passingGates(),
        obligations: [],
        expectedObligationIds: [],
        lockStatus: "approved",
        meta: { profile: "verified" },
      });

      let irSchemaOk = true;
      try {
        compileDesignIr(rootDir);
      } catch (err) {
        if (err?.code === "DESIGN_IR_SCHEMA_INVALID" && String(err.message).includes("ungroundedOk")) {
          irSchemaOk = false;
        } else {
          throw err;
        }
      }

      if (!irSchemaOk) {
        // Known P0 3b1cc5f schema bug: cli/design/schemas/design-ir.v1.schema.json omits ungroundedOk.
        // Preflight must still fail closed (never skip verifyDesignLock on structured/verified locks).
        const closedRes = await checkReleasePreflight({ rootDir, target: "local", trustDir });
        assert.equal(closedRes.ok, false);
        assert.equal(closedRes.status, "FAIL");
        assert.ok(closedRes.reasons.some((r) => r.includes("DESIGN_LOCK_VERIFY_FAILED")));
        return;
      }

      const okRes = await checkReleasePreflight({ rootDir, target: "local", trustDir });
      assert.equal(okRes.ok, true);

      // Mutate design.lock designDigest without updating source (keep status=approved) -> rejected by verifyDesignLock + DESIGN_LOCK_CHANGED
      const lockPath = path.join(rootDir, ".bloodworker", "design.lock");
      const lockObj = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      lockObj.designDigest = "f".repeat(64);
      fs.writeFileSync(lockPath, JSON.stringify(lockObj, null, 2) + "\n", "utf8");

      const badRes = await checkReleasePreflight({ rootDir, target: "local", trustDir });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.status, "FAIL");
      assert.ok(badRes.reasons.some((r) => r.includes("DESIGN_DIGEST_MISMATCH") || r.includes("DESIGN_LOCK_CHANGED")));
    } finally {
      if (prevTrust === undefined) delete process.env.BLOODWORKER_TRUST_DIR;
      else process.env.BLOODWORKER_TRUST_DIR = prevTrust;
      fs.rmSync(rootDir, { recursive: true, force: true });
      fs.rmSync(trustDir, { recursive: true, force: true });
    }
  });

  it("hashes short // @bw.design_ref target files into computeCandidateInventory and detects tampering", () => {
    const rootDir = createFixtureProject({ lockStatus: "approved", profile: "verified" });
    try {
      const refFile = path.join(rootDir, "design-notes.json");
      fs.writeFileSync(refFile, '{"invariant":"single_commit_v1"}\n', "utf8");
      const svcPath = path.join(rootDir, "service.blood");
      const origBlood = fs.readFileSync(svcPath, "utf8");
      fs.writeFileSync(svcPath, `// @bw.design_ref path="./design-notes.json"\n${origBlood}`, "utf8");

      const inv1 = computeCandidateInventory(rootDir);
      assert.ok(
        Boolean(inv1.artifacts && inv1.artifacts["design-notes.json"]),
        `Expected design-notes.json in inv.artifacts, got keys ${JSON.stringify(Object.keys(inv1.artifacts || {}))}`
      );

      fs.writeFileSync(refFile, '{"invariant":"tampered_after_verify"}\n', "utf8");
      const inv2 = computeCandidateInventory(rootDir);
      assert.notEqual(inv1.candidateDigest, inv2.candidateDigest, "Tampering with @bw.design_ref file must alter candidateDigest");
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
