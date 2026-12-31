/**
 * Run-scoped content-addressed session build & proof cache helper for `BW-FAST`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function createSessionBuildCache(prefix = "bw-fast-build-cache-") {
  const existing = process.env.BLOODWORKER_BUILD_CACHE_DIR;
  if (existing && fs.existsSync(existing)) {
    return {
      cacheDir: existing,
      owned: false,
      cleanup() {},
    };
  }
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(cacheDir, "wasm"), { recursive: true });
  fs.mkdirSync(path.join(cacheDir, "proof"), { recursive: true });
  return {
    cacheDir,
    owned: true,
    cleanup() {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    },
  };
}
