#!/usr/bin/env node
import { runCli } from "../cli/index.mjs";

runCli(process.argv.slice(2)).catch((err) => {
  console.error(`bloodworker error: ${err?.message || err}`);
  process.exit(1);
});
