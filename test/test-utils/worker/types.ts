import type { ChildProcess } from "node:child_process";

/** What `retryRun` reports, mirrored so the suite can assert on it. */
export interface RetryOutcome {
  ok: boolean;
  runId?: string;
  kind?: string;
  name?: string | null;
  resumed?: boolean;
  attempts?: number;
  reason?: string;
  message?: string;
  status?: string;
}

/** Knobs a worker reads from its environment. */
export interface WorkerOptions {
  /** Postgres URL. Required unless `sqlitePath` is provided. */
  pgUrl?: string;
  /** SQLite file path. When set, the worker configures SQLite instead of Postgres. */
  sqlitePath?: string;
  /** Redis URL, or `"memory"` for a process-local event store. */
  redisUrl?: string;
  /** Lease TTL in milliseconds. The worker clamps to a minimum of 5000. */
  leaseTtlMs?: number;
  /** Heartbeat interval in milliseconds, clamped to half the TTL. */
  heartbeatIntervalMs?: number;
  /** Recovery sweep interval in milliseconds. */
  sweepIntervalMs?: number;
  /** Maximum runs one recovery sweep will adopt at once. */
  maxAdoptPerSweep?: number;
  /** Resume cap, shared by the sweep and `retryRun`. */
  maxResumeAttempts?: number;
  /** Grace before a row with no registered runner is closed. */
  unclaimedGraceMs?: number;
  /** Event-store cap, so a test can force trimming cheaply. */
  streamMaxLen?: number;
  /** How long one blocking read waits. */
  blockMs?: number;
  /** How long finished runs stay in the local registry before disposal. */
  retainFinishedMs?: number;
  /** Set `false` to boot a replica that does NOT know the `stress` runner. */
  hasRunner?: boolean;
  /**
   * Name to register the `workflow` resumer under, default `"stress"`.
   *
   * Set this to anything else to make the replica *know* the kind but not the
   * run's name, which is the only way the sweep's "no runner registered" branch
   * runs at all.
   */
  runnerName?: string;
  /**
   * Use the in-process `MiniCache` event store instead of Redis.
   *
   * Gives cursor tests a second, independent implementation to hold to the
   * same contract as the Redis one.
   */
  memoryStore?: boolean;
  /**
   * Shift the worker process's own `Date.now()` forward by this many ms.
   *
   * Used to simulate a replica with a fast local clock: a lease that compares
   * against `Date.now()` steals live work immediately, while one that compares
   * against the database clock ignores local drift.
   */
  clockOffsetMs?: number;
}

/** One row from the worker's own forensic journal. */
export interface JournalRow {
  phase: string;
  owner: string;
  at: string;
}

/** One SSE frame decoded from `POST /stream`. */
export interface StreamFrame {
  id?: string;
  data: Record<string, unknown>;
}

/** One page returned by `POST /page`. */
export interface WorkerEventPage {
  ids: string[];
  events: Record<string, unknown>[];
  lastId: string;
  truncated?: boolean;
}

/** Health response from `GET /health`. */
export interface WorkerHealth {
  instanceId: string;
  pid: number;
  clockOffsetMs: number;
  nowMs: number;
}

/** Runtime handle and task counters reported by `GET /metrics`. */
export interface WorkerMetrics {
  localRunCount: number;
  runningTasks: number;
}

/** Result of publishing events into a worker's local `RunHandle`. */
export interface LocalPublishResult {
  firstId: string;
  lastId: string;
  survivingIds: string[];
}

/** The body `POST /start` accepts. */
export interface StartRunBody {
  runId: string;
  phases: string[];
  stepMs: number;
  name?: string;
  publishEvents?: boolean;
  /** If set, throw a transient network error (`ECONNRESET`) right before this phase. */
  failTransientAtPhase?: string;
  /** Delay before throwing `failTransientAtPhase`, letting a race land in flight. */
  pauseBeforeFailMs?: number;
  /** Delay after the last phase before returning, letting `requestAbort` race `finishRun`. */
  pauseBeforeFinishMs?: number;
}

/** The body `POST /persistChatRun` accepts. */
export interface PersistChatRunBody {
  runId: string;
  conversationId: number;
  status: "finished" | "aborted" | "failed";
  /** Optional assistant reply text fed into `TraceCollector` so `saveAssistantMessage` runs. */
  text?: string;
}

/** HTTP operations exposed by a running worker replica. */
export interface WorkerApi {
  health: () => Promise<WorkerHealth>;
  metrics: () => Promise<WorkerMetrics>;
  boot: () => Promise<void>;
  unboot: () => Promise<void>;
  startRecovery: () => Promise<void>;
  stopRecovery: () => Promise<void>;
  /** Start a run and return immediately; work continues in the worker. */
  start: (body: StartRunBody) => Promise<void>;
  /** Await a run this worker is executing, if any. */
  settle: (runId: string) => Promise<void>;
  journal: (runId: string) => Promise<JournalRow[]>;
  /** Try to claim `runId` as this replica. */
  claim: (runId: string) => Promise<boolean>;
  /** Try to abort `runId` from this replica. */
  abort: (runId: string) => Promise<boolean>;
  /** Age `runs.claimed_at` into the past so the lease reads as expired. */
  ageClaim: (runId: string, ageMs: number) => Promise<void>;
  /** Append `count` events to the run's stream, continuing `lastId`. */
  append: (
    runId: string,
    count: number,
    lastId?: string,
    done?: boolean,
  ) => Promise<string>;
  /** Publish `count` events into this worker's in-process `RunHandle`. */
  localPublish: (
    runId: string,
    count: number,
    done?: boolean,
  ) => Promise<LocalPublishResult>;
  /** Stream a run held in this worker's in-process `RunHandle` via `streamFromRun`. */
  localStream: (runId: string, since?: string) => Promise<StreamFrame[]>;
  /** Read one page of the run's stored event log. */
  page: (
    runId: string,
    afterId: string,
    count?: number,
  ) => Promise<WorkerEventPage>;
  /** Stream a run from the shared event store via `streamFromStore` until close. */
  stream: (runId: string, since?: string) => Promise<StreamFrame[]>;
  /** Build the live `GET /sse` URL for streaming `runId` via `streamFromStore`. */
  sseUrl: (runId: string, since?: string) => string;
  /** Delete a run's stored event log, as the retention path does. */
  dropStream: (runId: string) => Promise<void>;
  /** Finish a chat turn through `persistChatRun`, the real last writer. */
  persistChatRun: (body: PersistChatRunBody) => Promise<void>;
  /** Restart a closed run the way the HTTP retry endpoint does. */
  retry: (runId: string) => Promise<RetryOutcome>;
}

/** A live replica process plus the operations the suite drives it with. */
export interface Worker extends WorkerApi {
  /** Port the worker's HTTP API listens on. */
  port: number;
  /** `INSTANCE_ID` the worker computed, i.e. its lease identity. */
  instanceId: string;
  /** OS pid, so the test can signal it. */
  pid: number;
  /** The underlying child, for `SIGKILL` / `SIGSTOP` / `SIGCONT`. */
  child: ChildProcess;
  /** Every line the worker wrote to stdout, for failure output. */
  stdout: () => string;
  /** Every line the worker wrote to stderr, for failure output. */
  stderr: () => string;
  /** `SIGKILL` the process and wait for it to be gone. */
  kill: () => Promise<void>;
  /** `SIGKILL` without waiting, for a race that must land mid-write. */
  killNow: () => void;
  /** `SIGSTOP` the process, leaving its sockets open and its timers frozen. */
  pause: () => Promise<void>;
  /** `SIGCONT` the process after a `pause()`. */
  resume: () => Promise<void>;
  /** Ask the worker to exit cleanly, then wait. */
  stop: () => Promise<void>;
}
