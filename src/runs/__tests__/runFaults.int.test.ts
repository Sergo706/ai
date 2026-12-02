import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { compareIds } from "~/runs/eventStore/shared.js";
import {
  INTEGRATION_PG_URL,
  INTEGRATION_REDIS_URL,
} from "~~/test/integration.setup";
import {
  createPgStressHarness,
  duplicatePhases,
  eventually,
  openLiveSse,
  sleep,
  type PgStressHarness,
} from "~~/test/test-utils/runStressHelpers";

let harness: PgStressHarness;

beforeAll(async () => {
  harness = await createPgStressHarness();
});

afterEach(async () => {
  await harness.cleanupAfterEach();
});

afterAll(async () => {
  await harness.teardownAll();
});

describe("network faults, outages, and live SSE failover (multi-process)", () => {
  it("completes a workflow in Postgres when Redis suffers a real TCP outage mid-run", async () => {
    const redisProxy = await harness.createProxy(INTEGRATION_REDIS_URL);
    const proxiedRedisUrl = redisProxy.urlFor(INTEGRATION_REDIS_URL);

    const worker = await harness.spawn({
      redisUrl: proxiedRedisUrl,
      blockMs: 1_000,
    });
    const reader = await harness.spawn({
      redisUrl: proxiedRedisUrl,
      blockMs: 1_000,
    });

    const runId = `redis-outage-${randomUUID()}`;
    const phases = ["p1", "p2", "p3", "p4", "p5"];
    await worker.start({ runId, phases, stepMs: 400, publishEvents: true });

    const liveSse = await openLiveSse(reader.sseUrl(runId));
    await liveSse.waitForFrame(
      (f) => f.data.type === "phase" && f.data.phase === "p1",
    );

    // Real TCP outage: kill active Redis sockets and refuse new connections.
    await redisProxy.pause();
    await sleep(1_500);
    await redisProxy.resume();

    // Workflow must never crash or lose Postgres state due to Redis failure.
    const finalRow = await eventually(async () => {
      const row = await harness.readRun(runId);
      return row?.status === "finished" ? row : null;
    }, "workflow to finish in Postgres despite Redis outage");

    expect(finalRow.status).toBe("finished");
    const journal = await harness.readJournal(runId);
    expect(journal.map((r) => r.phase)).toEqual(phases);
    expect(duplicatePhases(journal)).toEqual([]);

    // The live reader must close cleanly instead of hanging indefinitely.
    const frames = await Promise.race([
      liveSse.done,
      sleep(10_000).then(() => {
        liveSse.abort();
        throw new Error("Live SSE reader hung after Redis outage");
      }),
    ]);
    expect(frames.some((f) => f.data.type === "phase")).toBe(true);

    // Both worker processes remain healthy and responsive after Redis returns.
    expect((await worker.health()).instanceId).toBe(worker.instanceId);
    expect((await reader.health()).instanceId).toBe(reader.instanceId);
  });

  it("closes streamFromStore cleanly without hanging during a sustained Redis outage", async () => {
    const redisProxy = await harness.createProxy(INTEGRATION_REDIS_URL);
    const proxiedRedisUrl = redisProxy.urlFor(INTEGRATION_REDIS_URL);

    const writer = await harness.spawn({ redisUrl: proxiedRedisUrl });
    const reader = await harness.spawn({
      redisUrl: proxiedRedisUrl,
      blockMs: 1_000,
    });

    const runId = `redis-sustained-down-${randomUUID()}`;
    await harness.seedRun({
      id: runId,
      kind: "workflow",
      status: "running",
      query: "redis-down",
      owner: writer.instanceId,
      claimedAt: sql`now()`,
    });

    await writer.append(runId, 2);
    const liveSse = await openLiveSse(reader.sseUrl(runId));
    await liveSse.waitForFrame((f) => f.data.type === "chunk");

    // Leave Redis down for the remainder of the tail so `waitForNext` fails.
    await redisProxy.pause();

    const startedAt = Date.now();
    const frames = await Promise.race([
      liveSse.done,
      sleep(15_000).then(() => {
        liveSse.abort();
        throw new Error("streamFromStore hung during sustained Redis outage");
      }),
    ]);

    expect(frames.length).toBeGreaterThanOrEqual(1);
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    // Reader process survived the Redis outage cleanly.
    expect((await reader.health()).pid).toBe(reader.pid);
  });

  it("survives a transient Postgres TCP drop during in-flight work without falsely aborting", async () => {
    const pgProxy = await harness.createProxy(INTEGRATION_PG_URL);
    const proxiedPgUrl = pgProxy.urlFor(INTEGRATION_PG_URL);

    const worker = await harness.spawn({
      pgUrl: proxiedPgUrl,
      leaseTtlMs: 8_000,
      heartbeatIntervalMs: 1_000,
    });

    const runId = `pg-drop-${randomUUID()}`;
    const phases = ["p1", "p2", "p3"];
    // Keep each phase longer than the 1.5s Postgres pause so `p2` is in-flight
    // while at least one 1s heartbeat hits a real TCP connection failure.
    await worker.start({ runId, phases, stepMs: 2_500 });

    await eventually(async () => {
      const rows = await harness.readJournal(runId);
      return rows.some((r) => r.phase === "p1") ? rows : null;
    }, "p1 to commit before Postgres TCP drop");

    // Abruptly sever Postgres sockets and hold a brief outage (< lease TTL)
    // so `startLeaseHeartbeat` hits real connection errors and must NOT treat
    // them as lease loss.
    await pgProxy.pause();
    await sleep(1_500);
    await pgProxy.resume();

    const finalRow = await eventually(async () => {
      const row = await harness.readRun(runId);
      return row?.status === "finished" ? row : null;
    }, "workflow to survive transient Postgres drop and finish");

    expect(finalRow.status).toBe("finished");
    expect(finalRow.attempts).toBe(0);
    const journal = await harness.readJournal(runId);
    expect(journal.map((r) => r.phase)).toEqual(phases);
    expect(duplicatePhases(journal)).toEqual([]);
  });

  it("recovers cleanly when a Postgres outage interrupts an active checkpoint write", async () => {
    const pgProxy = await harness.createProxy(INTEGRATION_PG_URL);
    const proxiedPgUrl = pgProxy.urlFor(INTEGRATION_PG_URL);

    const worker = await harness.spawn({
      pgUrl: proxiedPgUrl,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
    });
    const sweeper = await harness.spawn({
      pgUrl: proxiedPgUrl,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
      sweepIntervalMs: 100,
    });

    const runId = `pg-write-outage-${randomUUID()}`;
    const phases = ["p1", "p2", "p3", "p4"];
    // Short stepMs ensures `p2`'s checkpoint/journal write lands squarely inside
    // the 1.5s Postgres outage and fails mid-workflow.
    await worker.start({ runId, phases, stepMs: 300 });

    await eventually(async () => {
      const rows = await harness.readJournal(runId);
      return rows.some((r) => r.phase === "p1") ? rows : null;
    }, "p1 to commit before mid-write Postgres outage");

    await pgProxy.pause();
    await sleep(1_500);
    await pgProxy.resume();

    // Once Postgres is back, recovery adopts the disrupted run after lease TTL
    // expiry and finishes the remaining phases from the last checkpoint.
    await sweeper.boot();

    const finalRow = await eventually(async () => {
      const row = await harness.readRun(runId);
      return row?.status === "finished" ? row : null;
    }, "recovery to finish workflow after mid-write Postgres outage");

    expect(finalRow.status).toBe("finished");
    expect(finalRow.attempts).toBeGreaterThanOrEqual(1);
    const journal = await harness.readJournal(runId);
    expect(journal.map((r) => r.phase)).toEqual(phases);
    expect(duplicatePhases(journal)).toEqual([]);
  });

  it("grants a contested claimRun to exactly one of six concurrent OS processes", async () => {
    const replicas = await Promise.all(
      Array.from({ length: 6 }, () => harness.spawn({ leaseTtlMs: 5_000 })),
    );

    const runId = `claim-herd-${randomUUID()}`;
    await harness.seedRun({
      id: runId,
      kind: "workflow",
      status: "interrupted",
      query: "herd",
      checkpoint: { phase: "p1", state: {} },
      owner: null,
      claimedAt: null,
    });

    const results = await Promise.all(
      replicas.map(async (r) => ({
        instanceId: r.instanceId,
        won: await r.claim(runId),
      })),
    );

    const winners = results.filter((r) => r.won);
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => !r.won)).toHaveLength(5);

    const row = await harness.readRun(runId);
    expect(row?.status).toBe("running");
    expect(row?.owner).toBe(winners[0].instanceId);
  });

  it("delivers one monotonic, gap-free SSE stream across SIGKILL and replica takeover", async () => {
    const workerA = await harness.spawn({
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
    });
    const workerB = await harness.spawn({
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
      sweepIntervalMs: 100,
    });
    const reader = await harness.spawn({
      leaseTtlMs: 5_000,
      blockMs: 1_000,
    });

    const runId = `sse-failover-${randomUUID()}`;
    const phases = ["p1", "p2", "p3", "p4"];

    await workerA.start({ runId, phases, stepMs: 400, publishEvents: true });

    // Open a single live SSE connection on Replica C before the crash.
    const liveSse = await openLiveSse(reader.sseUrl(runId));
    await liveSse.waitForFrame(
      (f) => f.data.type === "phase" && f.data.phase === "p1",
    );

    // Crash Replica A hard while Replica C holds the live SSE stream open.
    await workerA.kill();

    // Start recovery on Replica B; it adopts after the 5s lease expires and
    // continues the exact same stream id sequence via `seedAfterId`.
    await workerB.boot();

    const frames = await Promise.race([
      liveSse.done,
      sleep(25_000).then(() => {
        liveSse.abort();
        throw new Error("Live SSE stream did not complete after failover");
      }),
    ]);

    const phaseFrames = frames.filter((f) => f.data.type === "phase");
    expect(phaseFrames.map((f) => f.data.phase)).toEqual(phases);
    expect(frames.filter((f) => f.data.type === "result")).toHaveLength(1);
    expect(frames.at(-1)?.data).toEqual({ type: "done" });
    expect(frames.filter((f) => f.data.type === "truncated")).toEqual([]);
    expect(frames.filter((f) => f.data.type === "error")).toEqual([]);

    // Every frame with an id must advance strictly monotonically across the
    // SIGKILL takeover boundary — zero duplicates, zero backwards jumps.
    const ids = frames
      .map((f) => f.id)
      .filter((id): id is string => id !== undefined);
    expect(ids.length).toBe(phases.length + 2);
    for (let i = 1; i < ids.length; i++) {
      expect(compareIds(ids[i - 1], ids[i])).toBe(-1);
    }

    const journal = await harness.readJournal(runId);
    expect(journal.map((r) => r.phase)).toEqual(phases);
    expect(duplicatePhases(journal)).toEqual([]);
    expect(journal[0].owner).toBe(workerA.instanceId);
    expect(journal[journal.length - 1].owner).toBe(workerB.instanceId);
  });
});
