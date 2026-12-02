import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Kysely, Selectable } from "kysely";
import { sql } from "kysely";
import type { Pool } from "pg";
import type Redis from "ioredis";

import type { Database, RunsTable } from "~/db/schema.js";
import {
  INTEGRATION_PG_URL,
  INTEGRATION_REDIS_URL,
} from "~~/test/integration.setup";
import { loadConfig, type LoadedConfig } from "~~/test/test-utils/config";
import { libLogger } from "~~/test/test-utils/logger";
import { spawnWorker, type Worker } from "~~/test/test-utils/worker";

const CLIENTS: { stop: () => Promise<void> }[] = [];
const WORKERS: Worker[] = [];
let db: Kysely<Database>;
let pool: Pool | undefined;
let env: LoadedConfig;
let redis: Redis | undefined;

const SETTLE_TIMEOUT_MS = 30_000;

async function eventually<T>(
  read: () => Promise<T | null | undefined | false>,
  what: string,
  timeoutMs = SETTLE_TIMEOUT_MS,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value) return value;
      last = value;
    } catch (err) {
      last = err;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  throw new Error(`Timed out waiting for ${what}. Last value: ${String(last)}`);
}

async function readRun(runId: string): Promise<Selectable<RunsTable> | null> {
  const row = await db
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", runId)
    .executeTakeFirst();
  return row ?? null;
}

async function workerOf(worker: Worker): Promise<Worker> {
  await worker.boot();
  return worker;
}

interface JournalEntry {
  phase: string;
  owner: string;
  at: string;
}

/**
 * Phases that more than one process executed.
 *
 * A resumer runs a phase, checkpoints it, and then appends to the journal — so
 * a phase listed twice means two processes genuinely executed it.
 */
function duplicates(entries: JournalEntry[]): string[] {
  const counts = new Map<string, string[]>();
  for (const entry of entries) {
    const owners = counts.get(entry.phase) ?? [];
    owners.push(entry.owner);
    counts.set(entry.phase, owners);
  }
  return [...counts.entries()]
    .filter(([, owners]) => owners.length > 1)
    .map(
      ([phase, owners]) =>
        `${phase} executed ${String(owners.length)}x by ${owners.join(", ")}`,
    );
}

async function replica(
  options: Partial<Parameters<typeof spawnWorker>[0]> = {},
): Promise<Worker> {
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
  WORKERS.push(worker);
  return worker;
}

async function createConversation(): Promise<number> {
  const row = await db
    .insertInto("conversations")
    .values({ user_id: "u-stress", title: "stress" })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

beforeAll(async () => {
  env = await loadConfig({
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
  CLIENTS.push({ stop: env.cleanup });
  db = env.mod.getDb();
  pool = env.pool;
  redis = env.redis;
});

afterEach(async () => {
  for (const worker of WORKERS.splice(0)) {
    await worker.kill().catch(() => undefined);
  }
  await sql`delete from ${sql.raw("stress_journal")}`.execute(db).catch(() => {
    // A test that never ran phases leaves the table uncreated.
  });
  await env.truncate();
});

afterAll(async () => {
  for (const client of CLIENTS.splice(0)) {
    await client.stop().catch(() => undefined);
  }
  await pool?.end().catch(() => undefined);
  redis?.disconnect();
});

describe("run system under real process failure", () => {
  it("resumes a SIGKILLed run at the phase after its checkpoint, once", async () => {
    const runId = randomUUID();
    const phases = ["one", "two", "three", "four", "five", "six"];
    const first = await replica();
    const second = await workerOf(await replica());

    await first.start({ runId, phases, stepMs: 400 });
    await eventually(
      async () => (await readRun(runId))?.checkpoint != null,
      "the first checkpoint",
    );

    await first.kill();

    const finished = await eventually(async () => {
      const row = await readRun(runId);
      return row?.status === "finished" ? row : null;
    }, "the survivor to finish the killed run");

    expect(finished.id).toBe(runId);
    expect(finished.status).toBe("finished");
    expect(finished.error).toBeNull();
    expect(finished.stop_reason).toBe("complete");
    expect(finished.attempts).toBe(1);

    const journal = await second.journal(runId);
    expect(journal.map((row) => row.phase)).toEqual(phases);
    expect(journal[0].owner).toBe(first.instanceId);
    expect(journal.at(-1)?.owner).toBe(second.instanceId);
    expect(duplicates(journal)).toEqual([]);
  }, 120_000);

  it("lets only one of two survivors adopt a dead owner's run", async () => {
    const runId = randomUUID();
    const phases = ["a", "b", "c", "d", "e"];
    const owner = await replica();
    const survivorA = await workerOf(await replica());
    const survivorB = await workerOf(await replica());

    await owner.start({ runId, phases, stepMs: 300 });
    await eventually(
      async () => (await readRun(runId))?.checkpoint != null,
      "the first checkpoint",
    );

    await owner.kill();

    const finished = await eventually(async () => {
      const row = await readRun(runId);
      return row?.status === "finished" ? row : null;
    }, "a survivor to finish the run");

    expect(finished.status).toBe("finished");
    expect(finished.error).toBeNull();
    expect(finished.stop_reason).toBe("complete");
    expect(finished.attempts).toBe(1);

    const journal = await survivorA.journal(runId);
    expect(journal.map((row) => row.phase)).toEqual(phases);
    expect(duplicates(journal)).toEqual([]);

    const owners = new Set(journal.map((row) => row.owner));
    expect(owners.size).toBe(2);
    expect(owners.has(owner.instanceId)).toBe(true);
    const winners = [...owners].filter((id) => id !== owner.instanceId);
    expect(winners).toHaveLength(1);
    expect([survivorA.instanceId, survivorB.instanceId]).toContain(winners[0]);
  }, 120_000);

  it("stops a woken zombie owner from overwriting the new owner's row", async () => {
    const runId = randomUUID();
    const phases = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
    const frozen = await replica();
    const rescuer = await workerOf(await replica());

    await frozen.start({ runId, phases, stepMs: 300 });
    await eventually(
      async () => (await readRun(runId))?.checkpoint != null,
      "the first checkpoint",
    );
    const checkpointBeforePause = JSON.parse(
      JSON.stringify((await readRun(runId))?.checkpoint),
    ) as { phase: string };

    await frozen.pause();

    const takenOver = await eventually(
      async () => {
        const row = await readRun(runId);
        return row?.owner === rescuer.instanceId ? row : null;
      },
      "the rescuer to claim the frozen owner's lease",
      20_000,
    );
    expect(takenOver.owner).toBe(rescuer.instanceId);

    await frozen.resume();

    // wait for BOTH the rescuer to finish AND the zombie's in-flight loop to
    // completely unwind, then re-read Postgres so any late zombie write shows up.
    await Promise.all([
      frozen.settle(runId),
      eventually(async () => {
        const row = await readRun(runId);
        return row?.status === "finished" ? row : null;
      }, "the rescuer to finish the run"),
    ]);

    const finalRow = await readRun(runId);
    expect(finalRow?.status).toBe("finished");
    expect(finalRow?.error).toBeNull();
    expect(finalRow?.stop_reason).toBe("complete");
    expect(finalRow?.attempts).toBe(1);
    expect([rescuer.instanceId, null]).toContain(finalRow?.owner);

    const checkpointAfter = JSON.parse(
      JSON.stringify(finalRow?.checkpoint),
    ) as {
      phase: string;
    };
    expect(checkpointAfter.phase).toBe("p8");
    expect(checkpointAfter.phase).not.toBe(checkpointBeforePause.phase);

    const allPhases = await rescuer.journal(runId);
    expect(duplicates(allPhases)).toEqual([]);
    expect(allPhases).toHaveLength(phases.length);
    expect([...new Set(allPhases.map((row) => row.phase))].sort()).toEqual(
      [...phases].sort(),
    );
  }, 120_000);

  it("keeps a cross-replica abort when the chat turn persists afterwards", async () => {
    const runId = randomUUID();
    const worker = await workerOf(await replica());
    const stopper = await workerOf(await replica());
    const conversationId = await createConversation();

    await db
      .insertInto("runs")
      .values({
        id: runId,
        kind: "chat",
        status: "running",
        query: "stress",
        conversation_id: conversationId,
        owner: worker.instanceId,
      })
      .execute();

    expect(await stopper.abort(runId)).toBe(true);

    await worker.persistChatRun({
      runId,
      conversationId,
      status: "finished",
    });

    const row = await readRun(runId);
    expect(row?.status).toBe("aborted");
  }, 60_000);

  it("does not let recovery's no-runner branch fail a run claimed mid-sweep", async () => {
    const sweeper = await replica({ runnerName: "stress" });
    const owner = await replica({ runnerName: "other" });
    const conversationId = await createConversation();

    const blockerId = randomUUID();
    const targetId = randomUUID();
    const canaryId = randomUUID();

    await db
      .insertInto("runs")
      .values([
        {
          id: blockerId,
          kind: "workflow",
          status: "running",
          query: "blocker",
          conversation_id: conversationId,
          owner: "dead-owner",
          claimed_at: new Date(Date.now() - 120_000).toISOString(),
          input: JSON.stringify({
            name: "stress",
            phases: ["b1", "b2", "b3"],
            stepMs: 500,
          }),
        },
        {
          id: targetId,
          kind: "workflow",
          status: "running",
          query: "target",
          conversation_id: conversationId,
          owner: "dead-owner",
          claimed_at: new Date(Date.now() - 90_000).toISOString(),
          input: JSON.stringify({ name: "other" }),
        },
        {
          id: canaryId,
          kind: "workflow",
          status: "running",
          query: "canary",
          conversation_id: conversationId,
          owner: "dead-owner",
          claimed_at: new Date(Date.now() - 60_000).toISOString(),
          input: JSON.stringify({ name: "other" }),
        },
      ])
      .execute();

    await sweeper.startRecovery();

    // Wait until sweeper is inside `adopt(blockerId)` — proving its single
    // `findResumableRuns()` query already fetched blocker, target, and canary.
    await eventually(
      async () => (await readRun(blockerId))?.owner === sweeper.instanceId,
      "sweeper to adopt the blocker row",
    );

    // Confirm sweeper has not visited target yet, then claim target live.
    expect((await readRun(targetId))?.status).toBe("running");
    expect(await owner.claim(targetId)).toBe(true);

    // Waiting for BOTH canary to fail and blocker to finish proves sweeper
    // walked past target and executed its fail path on the rest of the batch.
    const canaryRow = await eventually(async () => {
      const [canary, blocker] = await Promise.all([
        readRun(canaryId),
        readRun(blockerId),
      ]);
      if (canary?.status === "failed" && blocker?.status === "finished") {
        return canary;
      }
      return null;
    }, "sweeper to finish the batch and fail the canary row");

    await sweeper.stopRecovery();

    expect(canaryRow.status).toBe("failed");
    expect(canaryRow.error).toBe(
      'No runner is registered for workflow name "other"',
    );

    const targetRow = await readRun(targetId);
    expect(targetRow?.status).toBe("running");
    expect(targetRow?.owner).toBe(owner.instanceId);
    expect(targetRow?.error).toBeNull();
    expect(targetRow?.attempts).toBe(1);
  }, 60_000);

  it("does not let recovery's max-attempts branch fail a run claimed mid-sweep", async () => {
    const sweeper = await replica({
      runnerName: "stress",
      maxResumeAttempts: 3,
    });
    const owner = await replica({
      runnerName: "stress",
      maxResumeAttempts: 5,
    });
    const conversationId = await createConversation();

    const blockerId = randomUUID();
    const targetId = randomUUID();
    const canaryId = randomUUID();

    await db
      .insertInto("runs")
      .values([
        {
          id: blockerId,
          kind: "workflow",
          status: "running",
          query: "blocker",
          conversation_id: conversationId,
          owner: "dead-owner",
          attempts: 0,
          claimed_at: new Date(Date.now() - 120_000).toISOString(),
          input: JSON.stringify({
            name: "stress",
            phases: ["b1", "b2", "b3"],
            stepMs: 500,
          }),
        },
        {
          id: targetId,
          kind: "workflow",
          status: "running",
          query: "target",
          conversation_id: conversationId,
          owner: "dead-owner",
          attempts: 3,
          claimed_at: new Date(Date.now() - 90_000).toISOString(),
          input: JSON.stringify({ name: "stress" }),
        },
        {
          id: canaryId,
          kind: "workflow",
          status: "running",
          query: "canary",
          conversation_id: conversationId,
          owner: "dead-owner",
          attempts: 3,
          claimed_at: new Date(Date.now() - 60_000).toISOString(),
          input: JSON.stringify({ name: "stress" }),
        },
      ])
      .execute();

    await sweeper.startRecovery();

    await eventually(
      async () => (await readRun(blockerId))?.owner === sweeper.instanceId,
      "sweeper to adopt the blocker row",
    );

    expect((await readRun(targetId))?.status).toBe("running");
    expect(await owner.claim(targetId)).toBe(true);

    const canaryRow = await eventually(async () => {
      const [canary, blocker] = await Promise.all([
        readRun(canaryId),
        readRun(blockerId),
      ]);
      if (canary?.status === "failed" && blocker?.status === "finished") {
        return canary;
      }
      return null;
    }, "sweeper to finish the batch and fail the canary row");

    await sweeper.stopRecovery();

    expect(canaryRow.status).toBe("failed");
    expect(canaryRow.error).toBe(
      "Run abandoned after repeated resume attempts",
    );

    const targetRow = await readRun(targetId);
    expect(targetRow?.status).toBe("running");
    expect(targetRow?.owner).toBe(owner.instanceId);
    expect(targetRow?.error).toBeNull();
    expect(targetRow?.attempts).toBe(4);
  }, 60_000);

  it("does not let a replica with a fast clock steal a live lease", async () => {
    const runId = randomUUID();
    const phases = ["c1", "c2", "c3", "c4", "c5", "c6"];
    const owner = await replica({
      clockOffsetMs: 0,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
    });
    const fast = await replica({
      clockOffsetMs: 60_000,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
      sweepIntervalMs: 100,
    });

    const [ownerHealth, fastHealth] = await Promise.all([
      owner.health(),
      fast.health(),
    ]);
    expect(ownerHealth.clockOffsetMs).toBe(0);
    expect(fastHealth.clockOffsetMs).toBe(60_000);
    expect(fastHealth.nowMs - ownerHealth.nowMs).toBeGreaterThanOrEqual(50_000);

    await owner.start({ runId, phases, stepMs: 400 });
    await eventually(
      async () => (await readRun(runId))?.checkpoint != null,
      "owner's first checkpoint",
    );

    expect(await fast.claim(runId)).toBe(false);
    await fast.startRecovery();

    const finished = await eventually(async () => {
      const row = await readRun(runId);
      return row?.status === "finished" ? row : null;
    }, "owner to finish without split-brain");
    await owner.settle(runId);

    expect(finished.status).toBe("finished");
    expect(finished.error).toBeNull();
    expect(finished.stop_reason).toBe("complete");
    expect(finished.attempts).toBe(0);

    const journal = await owner.journal(runId);
    expect(journal.map((row) => row.phase)).toEqual(phases);
    expect([...new Set(journal.map((row) => row.owner))]).toEqual([
      owner.instanceId,
    ]);
    expect(duplicates(journal)).toEqual([]);
  }, 120_000);

  it("signals truncation on Redis when reattaching with a trimmed cursor", async () => {
    const runId = randomUUID();
    const writer = await replica({ streamMaxLen: 100 });
    const reader = await replica({ streamMaxLen: 100 });

    const trimmedAway = await writer.append(runId, 1);
    const lastChunkId = await writer.append(runId, 300, trimmedAway);

    const page = await reader.page(runId, trimmedAway, 10);
    expect(page.truncated).toBe(true);
    expect(page.ids).toHaveLength(10);
    expect(page.ids[0]).not.toBe(trimmedAway);

    const next = await reader.page(runId, page.lastId, 10);
    expect(next.truncated).toBeUndefined();
    expect(next.ids).toHaveLength(10);

    await writer.append(runId, 1, lastChunkId, true);
    const frames = await reader.stream(runId, trimmedAway);
    expect(frames[0]?.data).toEqual({
      type: "truncated",
      afterId: trimmedAway,
      firstAvailableId: page.ids[0],
    });
    expect(frames.at(-1)?.data).toEqual({ type: "done" });
    expect(frames.length).toBeGreaterThan(2);
  }, 60_000);

  it("signals truncation on memory for a trimmed cursor and ignores a future cursor", async () => {
    const worker = await replica({ streamMaxLen: 100, redisUrl: "memory" });

    const trimmedRunId = randomUUID();
    const trimmedAway = await worker.append(trimmedRunId, 1);
    await worker.append(trimmedRunId, 150, trimmedAway);

    const page = await worker.page(trimmedRunId, trimmedAway, 10);
    expect(page.truncated).toBe(true);
    expect(page.ids).toHaveLength(10);
    expect(page.ids[0]).not.toBe(trimmedAway);

    const next = await worker.page(trimmedRunId, page.lastId, 10);
    expect(next.truncated).toBeUndefined();
    expect(next.ids).toHaveLength(10);

    const futureRunId = randomUUID();
    const lastId = await worker.append(futureRunId, 5);
    const future = await worker.page(futureRunId, "9999999999999-0", 10);
    expect(future.ids).toEqual([]);
    expect(future.lastId).toBe("9999999999999-0");
    expect(future.truncated).toBeUndefined();
    expect(lastId).not.toBe("9999999999999-0");
  }, 60_000);

  it("finishes in Postgres and closes reattaching readers cleanly after a Redis flush mid-run", async () => {
    const runId = randomUUID();
    const phases = ["f1", "f2", "f3", "f4", "f5", "f6"];
    const worker = await replica({ blockMs: 1_000 });
    const reader = await replica({ blockMs: 1_000 });

    await worker.start({ runId, phases, stepMs: 400, publishEvents: true });

    const firstPage = await eventually(async () => {
      const page = await reader.page(runId, "0-0", 1);
      return page.ids.length > 0 ? page : null;
    }, "the workflow to publish its first Redis stream event");
    const preFlushId = firstPage.ids[0];

    // Live reader attached before the flush.
    const liveStreamPromise = reader.stream(runId, "0-0");

    await eventually(
      async () => (await worker.journal(runId)).length >= 2,
      "two phases to complete before flushing Redis",
    );

    if (!redis) throw new Error("Expected Redis client in integration setup");
    await redis.flushdb();

    // Reader reattaching immediately after the flush with a pre-flush cursor.
    const reattachedStreamPromise = reader.stream(runId, preFlushId);

    const [finished, liveStream, reattachedStream] = await Promise.all([
      eventually(async () => {
        const row = await readRun(runId);
        return row?.status === "finished" ? row : null;
      }, "the workflow to finish in Postgres after Redis flush"),
      liveStreamPromise,
      reattachedStreamPromise,
    ]);
    await worker.settle(runId);

    // Flush again after finish and verify a late reader falls back to the
    // Postgres liveness check and closes cleanly instead of hanging.
    await redis.flushdb();
    const postFinishStream = await reader.stream(runId, preFlushId);

    expect(finished.status).toBe("finished");
    expect(finished.error).toBeNull();
    expect(finished.stop_reason).toBe("complete");

    const journal = await worker.journal(runId);
    expect(journal.map((row) => row.phase)).toEqual(phases);
    expect(duplicates(journal)).toEqual([]);

    expect(liveStream.at(-1)?.data).toEqual({ type: "done" });
    expect(reattachedStream.at(-1)?.data).toEqual({ type: "done" });
    expect(postFinishStream).toEqual([{ data: { type: "done" } }]);
  }, 120_000);

  it("runs exactly one loop when retryRun races the recovery sweep", async () => {
    const runId = randomUUID();
    const phases = ["r1", "r2", "r3"];
    const worker = await replica();
    const other = await replica();
    const conversationId = await createConversation();

    await db
      .insertInto("runs")
      .values({
        id: runId,
        kind: "workflow",
        status: "interrupted",
        query: "stress",
        conversation_id: conversationId,
        input: JSON.stringify({ name: "stress", phases, stepMs: 200 }),
        checkpoint: JSON.stringify({
          version: 1,
          phase: "warmup",
          roundsDone: 0,
          state: { completed: [] },
        }),
        started_at: new Date(Date.now() - 3_600_000).toISOString(),
        finished_at: new Date(Date.now() - 3_600_000).toISOString(),
      })
      .execute();

    const [retried] = await Promise.all([
      worker.retry(runId),
      other.startRecovery().then(() => undefined),
    ]);

    expect(["ok", "already_running"]).toContain(
      retried.ok ? "ok" : retried.reason,
    );

    const finished = await eventually(async () => {
      const row = await readRun(runId);
      return row?.status === "finished" ? row : null;
    }, "the retried run to finish");

    expect(finished.status).toBe("finished");
    expect(finished.error).toBeNull();
    expect(finished.stop_reason).toBe("complete");
    expect(finished.attempts).toBe(1);

    const journal = await worker.journal(runId);
    expect(journal.map((row) => row.phase)).toEqual(phases);
    expect(new Set(journal.map((row) => row.owner)).size).toBe(1);
    expect(duplicates(journal)).toEqual([]);
  }, 60_000);
});
