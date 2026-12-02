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

  const pool = new Pool({ connectionString: env.pgUrl, max: 4 });
  const redis: Redis | "memory" = env.memoryStore
    ? "memory"
    : new Redis(env.redisUrl, {
        maxRetriesPerRequest: 3,
        lazyConnect: false,
      });

  await configuration({
    db: pool,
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
        maxAdoptPerSweep: 50,
        maxResumeAttempts: env.maxResumeAttempts,
        unclaimedGraceMs: env.unclaimedGraceMs,
      },
      eventStore: {
        maxStreamLen: env.streamMaxLen,
        blockMs: env.blockMs,
        ttlSeconds: 60,
        replayBatch: 500,
      },
      registry: { retainFinishedMs: 60_000 },
    },
  });

  const state: WorkerState = { running: new Map() };
  await ensureJournal();
  if (env.hasRunner) {
    registerRunResumer(makeResumer(env.runnerName, state.running));
  }

  const server = createServer(createRouteHandler(state));
  await new Promise<void>((resolve) => {
    server.listen(env.port, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;

  // The parent test process parses this line to learn the port and identity.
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
