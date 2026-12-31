/**
 * Test-facing re-export of the programmatic Miniflare v5 single-Worker harness
 * and POSIX negative-PID process-group daemon guard (`BW-FAST`).
 */
export {
  allocateFreePorts,
  bootSingleWorker,
  findFreePort,
  killProcessGroup,
  spawnManagedProcessGroup,
} from "../../cli/scenarios/single-worker-runner.mjs";
