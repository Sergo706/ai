import type { Kysely, Selectable } from "kysely";
import { sql } from "kysely";
import type { Database, MessagesTable, RunsTable } from "../../src/db/schema";
import {
  INTEGRATION_PG_URL,
  INTEGRATION_REDIS_URL,
} from "../integration.setup";
import { eventually, sleep } from "./async";
import { loadConfig, type LoadedConfig } from "./config";
import { insertConversation, seedRun, type SeedRunArgs } from "./dbFixtures";
import { libLogger } from "./logger";
import { startTcpProxy, type TcpProxy } from "./tcpProxy";
import {
  spawnWorker,
  type JournalRow,
  type StreamFrame,
  type Worker,
  type WorkerOptions,
} from "./worker";

export { eventually, sleep };

export const STRESS_JOURNAL_TABLE = "run_stress_journal";

/** Return any phase names that appear more than once in `entries`. */
export function duplicatePhases(entries: JournalRow[]): string[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.phase, (counts.get(entry.phase) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([phase]) => phase);
}

/** Live incremental SSE client connected to a worker's `GET /sse` route. */
export interface LiveSseReader {
  /** Frames received so far, updated as chunks arrive. */
  readonly frames: StreamFrame[];
  /** Resolves with all frames once the server closes the SSE response. */
  readonly done: Promise<StreamFrame[]>;
  /** Wait until a received frame matches `predicate`. */
  waitForFrame: (
    predicate: (frame: StreamFrame) => boolean,
    timeoutMs?: number,
  ) => Promise<StreamFrame>;
  /** Abort the underlying HTTP request. */
  abort: () => void;
}

/**
 * Open a streaming `text/event-stream` HTTP connection and parse frames
 * incrementally as they arrive.
 */
export async function openLiveSse(url: string): Promise<LiveSseReader> {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal });
  if (!response.ok || response.body === null) {
    throw new Error(`GET ${url} -> ${String(response.status)}`);
  }

  const frames: StreamFrame[] = [];
  const waiters = new Set<() => void>();
  const notify = (): void => {
    for (const wake of waiters) wake();
  };

  const body = response.body;

  const done = (async (): Promise<StreamFrame[]> => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done: finished, value } = await reader.read();
        if (finished) break;

        buffer += decoder.decode(value, { stream: true });
        let split = buffer.indexOf("\n\n");

        while (split !== -1) {
          const block = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          split = buffer.indexOf("\n\n");
          let id: string | undefined;
          let dataLine: string | undefined;

          for (const line of block.split("\n")) {
            if (line.startsWith("id: ")) id = line.slice(4);
            if (line.startsWith("data: ")) dataLine = line.slice(6);
          }

          if (dataLine !== undefined) {
            const parsed = JSON.parse(dataLine) as Record<string, unknown>;
            frames.push(
              id === undefined ? { data: parsed } : { id, data: parsed },
            );
            notify();
          }
        }
      }
    } finally {
      notify();
    }
    return frames;
  })();

  return {
    frames,
    done,
    waitForFrame(predicate, timeoutMs = 15_000): Promise<StreamFrame> {
      const existing = frames.find(predicate);
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise<StreamFrame>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(
            new Error(
              `Timed out waiting for matching SSE frame (received ${String(frames.length)} frames)`,
            ),
          );
        }, timeoutMs);

        timer.unref();
        const check = (): void => {
          const hit = frames.find(predicate);
          if (hit !== undefined) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve(hit);
          }
        };
        waiters.add(check);
        void done.then(() => {
          const hit = frames.find(predicate);
          if (hit === undefined && waiters.has(check)) {
            clearTimeout(timer);
            waiters.delete(check);
            reject(
              new Error(
                `SSE stream closed before matching frame arrived (${String(frames.length)} frames)`,
              ),
            );
          }
        });
      });
    },
    abort(): void {
      controller.abort();
    },
  };
}

/** Shared Postgres + Redis multi-process stress test harness. */
export interface PgStressHarness {
  readonly db: Kysely<Database>;
  readonly env: LoadedConfig;
  spawn: (options?: Partial<WorkerOptions>) => Promise<Worker>;
  createProxy: (targetUrl: string) => Promise<TcpProxy>;
  createConversation: () => Promise<number>;
  seedRun: (args: SeedRunArgs) => Promise<void>;
  readRun: (runId: string) => Promise<Selectable<RunsTable> | null>;
  readMessages: (
    conversationId: number,
  ) => Promise<Selectable<MessagesTable>[]>;
  readJournal: (runId: string) => Promise<JournalRow[]>;
  cleanupAfterEach: () => Promise<void>;
  teardownAll: () => Promise<void>;
}

/** Initialize a Postgres + Redis harness backed by Docker integration targets. */
export async function createPgStressHarness(): Promise<PgStressHarness> {
  const env = await loadConfig({
    dialect: "pg",
    pgUrl: INTEGRATION_PG_URL,
    redisUrl: INTEGRATION_REDIS_URL,
    logger: libLogger,
    dimensions: 8,
    overrides: {
      runs: {
        leaseTtlMs: 5_000,
        heartbeatIntervalMs: 1_000,
        recovery: {
          sweepIntervalMs: 100,
          maxAdoptPerSweep: 50,
          maxResumeAttempts: 3,
          unclaimedGraceMs: 0,
        },
        eventStore: {
          maxStreamLen: 100,
          blockMs: 1_000,
          ttlSeconds: 60,
          replayBatch: 500,
        },
        registry: { retainFinishedMs: 60_000 },
      },
    },
  });

  const db = env.mod.getDb();
  const workers: Worker[] = [];
  const proxies: TcpProxy[] = [];

  return {
    db,
    env,
    async spawn(options: Partial<WorkerOptions> = {}): Promise<Worker> {
      const worker = await spawnWorker({
        pgUrl: INTEGRATION_PG_URL,
        redisUrl: INTEGRATION_REDIS_URL,
        leaseTtlMs: 5_000,
        heartbeatIntervalMs: 1_000,
        sweepIntervalMs: 100,
        maxResumeAttempts: 3,
        unclaimedGraceMs: 0,
        streamMaxLen: 100,
        blockMs: 1_000,
        ...options,
      });
      workers.push(worker);
      return worker;
    },
    async createProxy(targetUrl: string): Promise<TcpProxy> {
      const proxy = await startTcpProxy(targetUrl);
      proxies.push(proxy);
      return proxy;
    },
    async createConversation(): Promise<number> {
      return await insertConversation(db, {
        userId: "u-stress",
        title: "stress",
      });
    },

    async seedRun(args: SeedRunArgs): Promise<void> {
      await seedRun(db, args);
    },
    async readRun(runId: string): Promise<Selectable<RunsTable> | null> {
      const row = await db
        .selectFrom("runs")
        .selectAll()
        .where("id", "=", runId)
        .executeTakeFirst();
      return row ?? null;
    },
    async readMessages(
      conversationId: number,
    ): Promise<Selectable<MessagesTable>[]> {
      return await db
        .selectFrom("messages")
        .selectAll()
        .where("conversation_id", "=", conversationId)
        .orderBy("id", "asc")
        .execute();
    },
    async readJournal(runId: string): Promise<JournalRow[]> {
      const result = await sql<JournalRow>`
        select phase, owner, at from ${sql.raw(STRESS_JOURNAL_TABLE)}
        where run_id = ${runId} order by id
      `.execute(db);
      return result.rows;
    },
    async cleanupAfterEach(): Promise<void> {
      for (const worker of workers.splice(0)) {
        await worker.kill().catch(() => undefined);
      }
      for (const proxy of proxies.splice(0)) {
        await proxy.close().catch(() => undefined);
      }
      await sql`delete from ${sql.raw(STRESS_JOURNAL_TABLE)}`
        .execute(db)
        .catch(() => {
          // Table is only created once a worker boots.
        });
      await env.truncate();
    },
    async teardownAll(): Promise<void> {
      for (const worker of workers.splice(0)) {
        await worker.kill().catch(() => undefined);
      }
      for (const proxy of proxies.splice(0)) {
        await proxy.close().catch(() => undefined);
      }
      await env.cleanup().catch(() => undefined);
      await env.pool?.end().catch(() => undefined);
      env.redis?.disconnect();
    },
  };
}
