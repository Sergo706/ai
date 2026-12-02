import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import { fromJson } from "~/db/utils.js";
import {
  createPgStressHarness,
  duplicatePhases,
  eventually,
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

describe("startRuns boot recovery and multi-replica chaos soak", () => {
  it("runs startRuns() on boot across mixed chat, uncheckpointed, checkpointed, and live sibling runs", async () => {
    const liveSibling = await harness.spawn({
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
    });
    const conversationId = await harness.createConversation();

    //  Live workflow actively heartbeated by sibling Replica A.
    const liveRunId = `boot-live-${randomUUID()}`;
    await liveSibling.start({
      runId: liveRunId,
      phases: ["p1", "p2", "p3"],
      stepMs: 600,
    });
    await eventually(async () => {
      const row = await harness.readRun(liveRunId);
      return row?.owner === liveSibling.instanceId ? row : null;
    }, "live sibling run to acquire lease");

    //  Two stale chat runs (no checkpoint -> interrupted, never adopted).
    const staleChatIds = [
      `boot-chat-1-${randomUUID()}`,
      `boot-chat-2-${randomUUID()}`,
    ];
    for (const id of staleChatIds) {
      await harness.seedRun({
        id,
        kind: "chat",
        status: "running",
        query: "stale chat",
        conversationId,
        owner: "dead-replica",
        claimedAt: sql`now() - interval '20 seconds'`,
      });
    }

    // Two stale workflows that crashed before saving their first checkpoint
    // (no checkpoint -> marked interrupted, never adopted).
    const earlyWorkflowIds = [
      `boot-early-1-${randomUUID()}`,
      `boot-early-2-${randomUUID()}`,
    ];
    for (const id of earlyWorkflowIds) {
      await harness.seedRun({
        id,
        kind: "workflow",
        status: "running",
        query: "early crash",
        input: {
          name: "stress",
          phases: ["p1", "p2"],
          stepMs: 40,
        },
        owner: "dead-replica",
        claimedAt: sql`now() - interval '20 seconds'`,
      });
    }

    // Two stale checkpointed workflows -> adopted on boot and completed.
    const checkpointedIds = [
      `boot-ckpt-1-${randomUUID()}`,
      `boot-ckpt-2-${randomUUID()}`,
    ];
    for (const id of checkpointedIds) {
      await harness.seedRun({
        id,
        kind: "workflow",
        status: "running",
        query: "checkpointed crash",
        input: {
          name: "stress",
          phases: ["p1", "p2", "p3"],
          stepMs: 40,
        },
        checkpoint: {
          phase: "p1",
          state: { completed: ["p1"], owner: "dead-replica" },
          roundsDone: 1,
        },
        owner: "dead-replica",
        claimedAt: sql`now() - interval '20 seconds'`,
      });
    }

    // Boot a fresh replica calling the real `startRuns()` entry point.
    const booter = await harness.spawn({
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
      sweepIntervalMs: 100,
    });
    await booter.boot();

    // Both checkpointed workflows must be adopted and driven to finished.
    for (const id of checkpointedIds) {
      const row = await eventually(async () => {
        const current = await harness.readRun(id);
        return current?.status === "finished" ? current : null;
      }, `checkpointed run ${id} to finish after startRuns()`);

      expect(row.attempts).toBe(1);
      const journal = await harness.readJournal(id);
      expect(journal.map((r) => r.phase)).toEqual(["p2", "p3"]);
      expect(journal.every((r) => r.owner === booter.instanceId)).toBe(true);
    }

    // All uncheckpointed abandoned runs must be marked interrupted, never adopted.
    for (const id of [...staleChatIds, ...earlyWorkflowIds]) {
      const row = await eventually(async () => {
        const current = await harness.readRun(id);
        return current?.status === "interrupted" ? current : null;
      }, `abandoned run ${id} to transition to interrupted`);

      expect(row.owner).toBeNull();
      expect(row.attempts).toBe(0);
    }

    // Sibling Replica A's healthy live run must finish untouched by booter.
    const liveFinal = await eventually(async () => {
      const current = await harness.readRun(liveRunId);
      return current?.status === "finished" ? current : null;
    }, "live sibling run to complete untouched");

    expect(liveFinal.attempts).toBe(0);
    const liveJournal = await harness.readJournal(liveRunId);
    expect(liveJournal.map((r) => r.phase)).toEqual(["p1", "p2", "p3"]);
    expect(liveJournal.every((r) => r.owner === liveSibling.instanceId)).toBe(
      true,
    );
  });

  it("completes 24 concurrent workflows across 4 replicas with batched recovery, repeated SIGKILLs, and zero handle leaks", async () => {
    const worker1 = await harness.spawn({
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
      sweepIntervalMs: 150,
      maxAdoptPerSweep: 5,
      retainFinishedMs: 500,
    });
    const worker2 = await harness.spawn({
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
      sweepIntervalMs: 150,
      maxAdoptPerSweep: 5,
      retainFinishedMs: 500,
    });
    const survivor1 = await harness.spawn({
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
      sweepIntervalMs: 150,
      maxAdoptPerSweep: 5,
      retainFinishedMs: 500,
    });
    const survivor2 = await harness.spawn({
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
      sweepIntervalMs: 150,
      maxAdoptPerSweep: 5,
      retainFinishedMs: 500,
    });

    const totalRuns = 24;
    const phases = ["p1", "p2", "p3"];
    const runIds = Array.from(
      { length: totalRuns },
      (_, idx) => `soak-${String(idx)}-${randomUUID()}`,
    );

    // Split 24 concurrent workflows evenly across worker1 and worker2 with
    // live event-store publishing enabled so RunRegistry + appendQueues are
    // exercised under real concurrent load.
    await Promise.all(
      runIds.map((runId, idx) => {
        const target = idx % 2 === 0 ? worker1 : worker2;
        return target.start({
          runId,
          phases,
          stepMs: 300,
          publishEvents: true,
        });
      }),
    );

    // Wait until at least half the runs have committed their first checkpoint.
    await eventually(async () => {
      const counts = await Promise.all(
        runIds.map(async (id) => (await harness.readJournal(id)).length),
      );
      return counts.filter((c) => c >= 1).length >= 16 ? true : null;
    }, "initial checkpoints before chaos SIGKILL");

    // Kill worker1 immediately, then boot survivors, then kill worker2 mid-run
    // so recovery must drain abandoned runs across multiple maxAdoptPerSweep=5 batches.
    await worker1.kill();
    await Promise.all([survivor1.boot(), survivor2.boot()]);
    await sleep(300);
    await worker2.kill();

    // Every single run that checkpointed must finish; any run killed before
    // its very first checkpoint cleanly becomes `interrupted` (zero stuck `running`).
    await eventually(
      async () => {
        const rows = await Promise.all(runIds.map((id) => harness.readRun(id)));
        const allSettled = rows.every(
          (r) => r !== null && r.status !== "running",
        );
        return allSettled ? rows : null;
      },
      "all 24 soak runs to settle after dual SIGKILL",
      60_000,
    );

    const finalRows = await Promise.all(
      runIds.map(async (id) => ({
        id,
        row: await harness.readRun(id),
        journal: await harness.readJournal(id),
      })),
    );

    let finishedCount = 0;
    let rescuedCount = 0;
    const survivorIds = new Set([survivor1.instanceId, survivor2.instanceId]);
    for (const { row, journal } of finalRows) {
      expect(row).not.toBeNull();
      expect(duplicatePhases(journal)).toEqual([]);
      if (row?.status === "finished") {
        finishedCount++;
        const ckpt = fromJson<{
          phase: string;
          state: { completed: string[] };
          roundsDone: number;
        }>(
          row.checkpoint as
            | string
            | {
                phase: string;
                state: { completed: string[] };
                roundsDone: number;
              }
            | null,
        );
        // Every phase must be durably checkpointed in order. Note that a hard
        // `SIGKILL` on worker1/worker2 can land in the narrow gap between
        // `saveCheckpoint` and the test-only `journalPhase` insert, so a killed
        // worker's last checkpointed phase may omit a journal row; surviving
        // workers (and the final phase) must always be journaled with zero dupes.
        expect(ckpt?.phase).toBe("p3");
        expect(ckpt?.state.completed).toEqual(phases);
        expect(ckpt?.roundsDone).toBe(3);
        expect(journal.at(-1)?.phase).toBe("p3");
        const journaledPhases = journal.map((r) => r.phase);
        for (const phase of journaledPhases) {
          expect(phases).toContain(phase);
        }
        if (row.attempts >= 1) {
          rescuedCount++;
          expect(survivorIds.has(journal.at(-1)?.owner ?? "")).toBe(true);
        }
      } else {
        // Only runs killed before writing any checkpoint may end `interrupted`.
        expect(row?.status).toBe("interrupted");
        expect(row?.checkpoint).toBeNull();
        expect(journal).toEqual([]);
      }
    }

    // Prove genuine recovery work happened across multiple batches (> maxAdoptPerSweep).
    expect(finishedCount).toBeGreaterThanOrEqual(16);
    expect(rescuedCount).toBeGreaterThan(5);

    // After `retainFinishedMs` (500ms) elapses, `scheduleDisposal` must have
    // cleared every local `RunHandle` on both surviving replicas (zero leaks).
    await eventually(
      async () => {
        const m1 = await survivor1.metrics();
        const m2 = await survivor2.metrics();
        return m1.localRunCount === 0 && m2.localRunCount === 0 ? true : null;
      },
      "scheduleDisposal to drain all local RunHandles on surviving replicas",
      10_000,
    );

    expect((await survivor1.metrics()).localRunCount).toBe(0);
    expect((await survivor2.metrics()).localRunCount).toBe(0);
  });
});
