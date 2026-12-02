import { envBool, envInt, envRequired, envStr } from "@riavzon/utils/server";
import type { WorkerOptions } from "./types";

/** Parsed worker configuration read from `RUN_WORKER_*` environment variables. */
export interface WorkerEnv {
  port: number;
  pgUrl: string;
  sqlitePath: string;
  redisUrl: string;
  leaseTtlMs: number;
  heartbeatIntervalMs: number;
  sweepIntervalMs: number;
  maxAdoptPerSweep: number;
  maxResumeAttempts: number;
  unclaimedGraceMs: number;
  streamMaxLen: number;
  blockMs: number;
  retainFinishedMs: number;
  hasRunner: boolean;
  /**
   * Name the replica registers its resumer under.
   *
   * The sweep's "no runner registered" branch only runs on a replica that knows
   * the `workflow` kind but under a name the run did not ask for; a replica
   * with no resumer at all skips the sweep entirely.
   */
  runnerName: string;
  /** Use the in-process `MiniCache` event store instead of Redis. */
  memoryStore: boolean;
}

/** Read and validate worker configuration inside the child process. */
export function readWorkerEnv(): WorkerEnv {
  const sqlitePath = envStr("RUN_WORKER_SQLITE", "");
  const redisUrl = envStr("RUN_WORKER_REDIS", "memory");
  return {
    port: envInt("RUN_WORKER_PORT", 0, { min: 0 }),
    pgUrl: sqlitePath === "" ? envRequired("RUN_WORKER_PG") : "",
    sqlitePath,
    redisUrl,
    leaseTtlMs: envInt("RUN_WORKER_LEASE_TTL_MS", 5_000, { min: 1 }),
    heartbeatIntervalMs: envInt("RUN_WORKER_HEARTBEAT_MS", 1_000, { min: 1 }),
    sweepIntervalMs: envInt("RUN_WORKER_SWEEP_MS", 100, { min: 1 }),
    maxAdoptPerSweep: envInt("RUN_WORKER_MAX_ADOPT", 50, { min: 1 }),
    maxResumeAttempts: envInt("RUN_WORKER_MAX_RESUME_ATTEMPTS", 3, { min: 0 }),
    unclaimedGraceMs: envInt("RUN_WORKER_UNCLAIMED_GRACE_MS", 0, { min: 0 }),
    streamMaxLen: envInt("RUN_WORKER_STREAM_MAX_LEN", 100, { min: 1 }),
    blockMs: envInt("RUN_WORKER_BLOCK_MS", 1_000, { min: 1 }),
    retainFinishedMs: envInt("RUN_WORKER_RETAIN_FINISHED_MS", 60_000, {
      min: 0,
    }),
    hasRunner: envBool("RUN_WORKER_RUNNER", true),
    runnerName: envStr("RUN_WORKER_RUNNER_NAME", "stress"),
    memoryStore: redisUrl === "memory",
  };
}

/** Build the child-process environment matching `readWorkerEnv()`. */
export function buildWorkerEnv(options: WorkerOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    RUN_WORKER_PG: options.pgUrl ?? "",
    RUN_WORKER_SQLITE: options.sqlitePath ?? "",
    RUN_WORKER_REDIS:
      options.memoryStore === true ? "memory" : (options.redisUrl ?? "memory"),
    RUN_WORKER_LEASE_TTL_MS: String(options.leaseTtlMs ?? 5_000),
    RUN_WORKER_HEARTBEAT_MS: String(options.heartbeatIntervalMs ?? 1_000),
    RUN_WORKER_SWEEP_MS: String(options.sweepIntervalMs ?? 100),
    RUN_WORKER_MAX_ADOPT: String(options.maxAdoptPerSweep ?? 50),
    RUN_WORKER_MAX_RESUME_ATTEMPTS: String(options.maxResumeAttempts ?? 3),
    RUN_WORKER_UNCLAIMED_GRACE_MS: String(options.unclaimedGraceMs ?? 0),
    RUN_WORKER_STREAM_MAX_LEN: String(options.streamMaxLen ?? 100),
    RUN_WORKER_BLOCK_MS: String(options.blockMs ?? 1_000),
    RUN_WORKER_RETAIN_FINISHED_MS: String(options.retainFinishedMs ?? 60_000),
    RUN_WORKER_RUNNER: options.hasRunner === false ? "off" : "on",
    RUN_WORKER_RUNNER_NAME: options.runnerName ?? "stress",
    RUN_WORKER_CLOCK_OFFSET_MS: String(options.clockOffsetMs ?? 0),
  };
  // `PORT` in the parent environment must not leak into the worker's choice of
  // port; the worker listens on an ephemeral port it reports back instead.
  delete env.PORT;
  return env;
}
