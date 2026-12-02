import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sql } from "kysely";
import {
  createPgStressHarness,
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

describe("run fencing gaps and abort races (multi-process)", () => {
  it("emits a truncated frame from streamFromRun when the local ring buffer evicted the cursor", async () => {
    const worker = await harness.spawn({ streamMaxLen: 100 });
    const runId = `local-trim-${randomUUID()}`;

    const published = await worker.localPublish(runId, 140, true);
    expect(published.survivingIds).toHaveLength(100);
    expect(published.firstId).not.toBe(published.survivingIds[0]);

    const frames = await worker.localStream(runId, published.firstId);
    expect(frames[0]).toEqual({
      data: {
        type: "truncated",
        afterId: published.firstId,
        firstAvailableId: published.survivingIds[0],
      },
    });
    expect(frames.slice(1).map((f) => f.id)).toEqual(published.survivingIds);
    expect(frames.at(-1)?.data).toEqual({ type: "done" });

    // An unknown cursor strictly newer than the newest id must not replay
    // older events from index 0.
    const futureCursor = `${String(Date.now() + 3_600_000)}-0`;
    const futureFrames = await worker.localStream(runId, futureCursor);
    expect(futureFrames.filter((f) => f.data.type === "chunk")).toEqual([]);
    expect(futureFrames.filter((f) => f.data.type === "truncated")).toEqual([]);
  });

  it("evaluates unclaimedGraceMs against the database clock, not the sweeper's local clock", async () => {
    const owner = await harness.spawn({ leaseTtlMs: 5_000 });
    const fastSweeper = await harness.spawn({
      leaseTtlMs: 5_000,
      sweepIntervalMs: 100,
      unclaimedGraceMs: 60_000,
      runnerName: "other-runner",
      clockOffsetMs: 15 * 60_000,
    });

    const health = await fastSweeper.health();
    expect(health.clockOffsetMs).toBe(15 * 60_000);

    // Row 1: 8s old (past 5s lease TTL, still well inside 60s unclaimed grace).
    const recentRunId = `grace-recent-${randomUUID()}`;
    await harness.seedRun({
      id: recentRunId,
      kind: "workflow",
      status: "running",
      query: "grace-recent",
      input: { name: "stress" },
      checkpoint: { phase: "p1", state: {} },
      owner: owner.instanceId,
      claimedAt: sql`now() - interval '8 seconds'`,
    });

    // Row 2: 90s old (past both 5s lease TTL and 60s unclaimed grace).
    // Acts as a positive control proving the sweeper genuinely executed.
    const expiredRunId = `grace-expired-${randomUUID()}`;
    await harness.seedRun({
      id: expiredRunId,
      kind: "workflow",
      status: "running",
      query: "grace-expired",
      input: { name: "stress" },
      checkpoint: { phase: "p1", state: {} },
      owner: owner.instanceId,
      claimedAt: sql`now() - interval '90 seconds'`,
    });

    await fastSweeper.startRecovery();

    const expired = await eventually(async () => {
      const row = await harness.readRun(expiredRunId);
      return row?.status === "failed" ? row : null;
    }, "expired unclaimed run to fail after grace window");
    expect(expired.status).toBe("failed");

    // Give the fast-clock sweeper several additional ticks to prove it still
    // does not touch the row that is inside the DB-clock grace window.
    await sleep(600);
    await fastSweeper.stopRecovery();

    const recent = await harness.readRun(recentRunId);
    expect(recent?.status).toBe("running");
    expect(recent?.owner).toBe(owner.instanceId);
  });

  it("does not insert an orphaned assistant message when persistChatRun loses to cross-replica abort", async () => {
    const worker = await harness.spawn();
    const stopper = await harness.spawn();
    const conversationId = await harness.createConversation();
    const runId = `chat-abort-msg-${randomUUID()}`;

    await harness.seedRun({
      id: runId,
      kind: "chat",
      status: "running",
      query: "abort me",
      conversationId,
      owner: worker.instanceId,
      claimedAt: sql`now()`,
    });

    expect(await stopper.abort(runId)).toBe(true);

    await worker.persistChatRun({
      runId,
      conversationId,
      status: "finished",
      text: "late assistant reply that must not be persisted",
    });

    const row = await harness.readRun(runId);
    expect(row?.status).toBe("aborted");
    expect(row?.message_id).toBeNull();

    const messages = await harness.readMessages(conversationId);
    expect(messages).toEqual([]);
  });

  it("writes at most one assistant message when concurrent or non-owner writers call persistChatRun", async () => {
    const owner = await harness.spawn();
    const intruder = await harness.spawn();
    const conversationId = await harness.createConversation();
    const runId = `chat-owner-msg-${randomUUID()}`;

    await harness.db
      .insertInto("runs")
      .values({
        id: runId,
        kind: "chat",
        status: "running",
        query: "concurrent persist",
        conversation_id: conversationId,
        owner: owner.instanceId,
        claimed_at: sql`now()` as unknown as string,
      })
      .execute();

    // Intruder does not own the lease — its write must be rejected completely,
    // leaving both `runs` and `messages` untouched.
    await intruder.persistChatRun({
      runId,
      conversationId,
      status: "finished",
      text: "intruder reply",
    });

    expect((await harness.readRun(runId))?.status).toBe("running");
    expect(await harness.readMessages(conversationId)).toEqual([]);

    // Now race two concurrent `persistChatRun` calls from the real owner.
    await Promise.all([
      owner.persistChatRun({
        runId,
        conversationId,
        status: "finished",
        text: "owner reply A",
      }),
      owner.persistChatRun({
        runId,
        conversationId,
        status: "finished",
        text: "owner reply B",
      }),
    ]);

    const row = await harness.readRun(runId);
    const messages = await harness.readMessages(conversationId);
    expect(row?.status).toBe("finished");
    expect(messages).toHaveLength(1);
    expect(row?.message_id).toBe(messages[0].id);
  });

  it("keeps status aborted when requestAbort races finishRun at workflow completion", async () => {
    const worker = await harness.spawn({
      leaseTtlMs: 10_000,
      heartbeatIntervalMs: 5_000,
    });
    const stopper = await harness.spawn();
    const runId = `abort-vs-finish-${randomUUID()}`;

    await worker.start({
      runId,
      phases: ["p1"],
      stepMs: 80,
      pauseBeforeFinishMs: 700,
    });

    await eventually(async () => {
      const rows = await worker.journal(runId);
      return rows.some((r) => r.phase === "p1") ? rows : null;
    }, "phase p1 to finish before final pause");

    // Abort lands while the workflow is paused right before returning to
    // `finishRun`, and before the 5s heartbeat interval has ticked.
    expect(await stopper.abort(runId)).toBe(true);
    await worker.settle(runId);

    const row = await harness.readRun(runId);
    expect(row?.status).toBe("aborted");
  });

  it("keeps status aborted when requestAbort races a transient workflow error and never auto-resumes", async () => {
    const worker = await harness.spawn({
      leaseTtlMs: 10_000,
      heartbeatIntervalMs: 5_000,
    });
    const stopper = await harness.spawn();
    const sweeper = await harness.spawn({
      leaseTtlMs: 5_000,
      sweepIntervalMs: 100,
    });
    const runId = `abort-vs-transient-${randomUUID()}`;

    await worker.start({
      runId,
      phases: ["p1", "p2", "p3"],
      stepMs: 80,
      failTransientAtPhase: "p2",
      pauseBeforeFailMs: 700,
    });

    await eventually(async () => {
      const rows = await worker.journal(runId);
      return rows.some((r) => r.phase === "p1") ? rows : null;
    }, "phase p1 checkpoint before transient failure");

    // Abort lands while `execute` is paused right before throwing ECONNRESET,
    // and well before the 5s heartbeat polls the aborted flag.
    expect(await stopper.abort(runId)).toBe(true);
    await worker.settle(runId);

    const afterError = await harness.readRun(runId);
    expect(afterError?.status).toBe("aborted");

    // Boot a sweeper and verify it never resurrects the aborted run.
    await sweeper.startRecovery();
    await sleep(600);
    await sweeper.stopRecovery();

    const afterSweep = await harness.readRun(runId);
    expect(afterSweep?.status).toBe("aborted");
    expect(afterSweep?.attempts).toBe(0);
    expect((await harness.readJournal(runId)).map((r) => r.phase)).toEqual([
      "p1",
    ]);
  });
});
