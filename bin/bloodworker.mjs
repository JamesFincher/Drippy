#!/usr/bin/env node
import { injectHermeticToolchainEnv } from "../cli/doctor.mjs";
import { runCli } from "../cli/index.mjs";

injectHermeticToolchainEnv();

runCli(process.argv.slice(2)).catch((err) => {
  console.error(`bloodworker error: ${err?.message || err}`);
  process.exit(1);
});
