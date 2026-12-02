import { CLOCK_OFFSET_MS } from "./clock";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Redis from "ioredis";
import { Pool } from "pg";
import OpenAI from "openai";
import { configuration } from "../../../src/config/config";
import { INSTANCE_ID } from "../../../src/models/runLease";
import { registerRunResumer } from "../../../src/runs/resumerRegistry";
import { readWorkerEnv } from "./env";
import { createRouteHandler, type WorkerState } from "./routes";
import { ensureJournal, makeResumer } from "./workflow";

async function main(): Promise<void> {
  const env = readWorkerEnv();
  const isSqlite = env.sqlitePath !== "";

  let db: Pool | string;
  if (isSqlite) {
    db = env.sqlitePath;
  } else {
    const pool = new Pool({ connectionString: env.pgUrl, max: 4 });
    pool.on("error", () => undefined);
    db = pool;
  }

  let redis: Redis | "memory";
  if (env.memoryStore) {
    redis = "memory";
  } else {
    const client = new Redis(env.redisUrl, {
      maxRetriesPerRequest: 3,
      lazyConnect: false,
    });
    client.on("error", () => undefined);
    redis = client;
  }

  await configuration({
    db,
    redis,
    openAiConfig: new OpenAI({
      apiKey: "worker",
      baseURL: "http://127.0.0.1:1/v1",
    }),
    embeddingConfig: {
      client: new OpenAI({
        apiKey: "worker",
        baseURL: "http://127.0.0.1:1/v1",
      }),
      dimensions: 8,
      matchingModel: "worker",
      retrievalModel: "worker",
    },
    runs: {
      leaseTtlMs: env.leaseTtlMs,
      heartbeatIntervalMs: env.heartbeatIntervalMs,
      recovery: {
        sweepIntervalMs: env.sweepIntervalMs,
        maxAdoptPerSweep: env.maxAdoptPerSweep,
        maxResumeAttempts: env.maxResumeAttempts,
        unclaimedGraceMs: env.unclaimedGraceMs,
      },
      eventStore: {
        maxStreamLen: env.streamMaxLen,
        blockMs: env.blockMs,
        ttlSeconds: 60,
        replayBatch: 500,
      },
      registry: { retainFinishedMs: env.retainFinishedMs },
    },
  });

  const state: WorkerState = { running: new Map(), isSqlite };
  await ensureJournal(isSqlite);

  if (env.hasRunner) {
    registerRunResumer(makeResumer(env.runnerName, state.running));
  }

  const server = createServer(createRouteHandler(state));
  await new Promise<void>((resolve) => {
    server.listen(env.port, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  process.stdout.write(
    `${JSON.stringify({
      ready: true,
      port: address.port,
      instanceId: INSTANCE_ID,
      pid: process.pid,
      clockOffsetMs: CLOCK_OFFSET_MS,
    })}\n`,
  );
}

void main().catch((err: unknown) => {
  process.stderr.write(
    `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
