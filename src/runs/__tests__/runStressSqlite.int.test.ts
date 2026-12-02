import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import SQLite from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  STRESS_JOURNAL_TABLE,
  duplicatePhases,
  eventually,
  sleep,
} from "~~/test/test-utils/runStressHelpers";
import {
  spawnWorker,
  type JournalRow,
  type Worker,
  type WorkerOptions,
} from "~~/test/test-utils/worker";

const WORKERS: Worker[] = [];
const TEMP_FILES: string[] = [];

function createTempSqlitePath(): string {
  const filePath = path.join(
    tmpdir(),
    `riavzon-ai-run-stress-${randomUUID()}.db`,
  );
  TEMP_FILES.push(filePath);
  return filePath;
}

async function spawnSqliteWorker(
  sqlitePath: string,
  options: Partial<WorkerOptions> = {},
): Promise<Worker> {
  const worker = await spawnWorker({
    sqlitePath,
    memoryStore: true,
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

interface SqliteRunRow {
  id: string;
  status: string;
  owner: string | null;
  claimed_at: string | null;
  started_at: string;
  finished_at: string | null;
  attempts: number;
  error: string | null;
}

function readSqliteRun(sqlitePath: string, runId: string): SqliteRunRow | null {
  const db = new SQLite(sqlitePath, { readonly: true });
  try {
    const row = db
      .prepare(
        "select id, status, owner, claimed_at, started_at, finished_at, attempts, error from runs where id = ?",
      )
      .get(runId) as SqliteRunRow | undefined;
    return row ?? null;
  } finally {
    db.close();
  }
}

function readSqliteJournal(sqlitePath: string, runId: string): JournalRow[] {
  const db = new SQLite(sqlitePath, { readonly: true });
  try {
    return db
      .prepare(
        `select phase, owner, at from ${STRESS_JOURNAL_TABLE} where run_id = ? order by id`,
      )
      .all(runId) as JournalRow[];
  } finally {
    db.close();
  }
}

afterEach(async () => {
  for (const worker of WORKERS.splice(0)) {
    await worker.kill().catch(() => undefined);
  }
  for (const filePath of TEMP_FILES.splice(0)) {
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${filePath}${suffix}`, { force: true });
    }
  }
});

describe("SQLite multi-process parity, dbTimestamp, busy contention, and memory streaming", () => {
  it("recovers cleanly across real OS SIGKILL on shared SQLite WAL with UTC dbTimestamp values", async () => {
    const sqlitePath = createTempSqlitePath();
    const workerA = await spawnSqliteWorker(sqlitePath);
    const workerB = await spawnSqliteWorker(sqlitePath);
    const workerC = await spawnSqliteWorker(sqlitePath);

    const runId = `sqlite-sigkill-${randomUUID()}`;
    const phases = ["p1", "p2", "p3", "p4"];

    await workerA.start({ runId, phases, stepMs: 400 });

    await eventually(async () => {
      const rows = readSqliteJournal(sqlitePath, runId);
      return rows.some((r) => r.phase === "p1") ? rows : null;
    }, "workerA to commit p1 on SQLite");

    await workerA.kill();
    await Promise.all([workerB.boot(), workerC.boot()]);

    const finalRow = await eventually(async () => {
      const row = readSqliteRun(sqlitePath, runId);
      return row?.status === "finished" ? row : null;
    }, "SQLite recovery to finish run after SIGKILL");

    const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    expect(finalRow.started_at).toMatch(isoUtc);
    expect(finalRow.finished_at).toMatch(isoUtc);
    expect(finalRow.attempts).toBe(1);

    const journal = readSqliteJournal(sqlitePath, runId);
    expect(journal.map((r) => r.phase)).toEqual(phases);
    expect(duplicatePhases(journal)).toEqual([]);
    expect(journal[0].owner).toBe(workerA.instanceId);
    const resumerOwners = new Set(journal.slice(1).map((r) => r.owner));
    expect(resumerOwners.size).toBe(1);
    const [winner] = resumerOwners;
    expect([workerB.instanceId, workerC.instanceId]).toContain(winner);
  });

  it("ignores local clock skew (+60s) on SQLite leases using SQLite server time", async () => {
    const sqlitePath = createTempSqlitePath();
    const workerA = await spawnSqliteWorker(sqlitePath, {
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 1_000,
    });
    const fastClockB = await spawnSqliteWorker(sqlitePath, {
      leaseTtlMs: 5_000,
      sweepIntervalMs: 100,
      clockOffsetMs: 60_000,
    });

    const runId = `sqlite-clock-${randomUUID()}`;
    const phases = ["p1", "p2", "p3", "p4"];

    await workerA.start({ runId, phases, stepMs: 450 });
    await eventually(async () => {
      const rows = readSqliteJournal(sqlitePath, runId);
      return rows.some((r) => r.phase === "p1") ? rows : null;
    }, "workerA to start heartbeating on SQLite");

    await fastClockB.boot();
    expect(await fastClockB.claim(runId)).toBe(false);

    const finalRow = await eventually(async () => {
      const row = readSqliteRun(sqlitePath, runId);
      return row?.status === "finished" ? row : null;
    }, "workerA to finish undisturbed by fast-clock SQLite replica");

    expect(finalRow.attempts).toBe(0);
    const journal = readSqliteJournal(sqlitePath, runId);
    expect(journal.map((r) => r.phase)).toEqual(phases);
    expect(journal.every((r) => r.owner === workerA.instanceId)).toBe(true);
  });

  it("handles concurrent multi-process SQLite writes without SQLITE_BUSY failures", async () => {
    const sqlitePath = createTempSqlitePath();
    // Bootstrap schema on the first worker before spawning siblings.
    const first = await spawnSqliteWorker(sqlitePath, {
      leaseTtlMs: 8_000,
      heartbeatIntervalMs: 1_000,
    });
    const siblings = await Promise.all([
      spawnSqliteWorker(sqlitePath, {
        leaseTtlMs: 8_000,
        heartbeatIntervalMs: 1_000,
      }),
      spawnSqliteWorker(sqlitePath, {
        leaseTtlMs: 8_000,
        heartbeatIntervalMs: 1_000,
      }),
      spawnSqliteWorker(sqlitePath, {
        leaseTtlMs: 8_000,
        heartbeatIntervalMs: 1_000,
      }),
    ]);
    const workers = [first, ...siblings];

    const phases = ["p1", "p2", "p3", "p4", "p5"];
    const runIds = Array.from(
      { length: 16 },
      (_, idx) => `sqlite-busy-${String(idx)}-${randomUUID()}`,
    );

    // Fire all 16 multi-phase workflows simultaneously across 4 OS processes
    // sharing one SQLite file so createRun, claimRun, heartbeats, checkpoints,
    // journal inserts, and finishRun contend aggressively on SQLite's write lock.
    await Promise.all(
      runIds.map((runId, idx) =>
        workers[idx % workers.length].start({
          runId,
          phases,
          stepMs: 20,
        }),
      ),
    );

    await eventually(async () => {
      const rows = runIds.map((id) => readSqliteRun(sqlitePath, id));
      return rows.every((r) => r !== null && r.status !== "running")
        ? rows
        : null;
    }, "all 16 concurrent multi-process SQLite runs to finish");

    for (const runId of runIds) {
      const row = readSqliteRun(sqlitePath, runId);
      expect(row?.status).toBe("finished");
      expect(row?.error).toBeNull();
      const journal = readSqliteJournal(sqlitePath, runId);
      expect(journal.map((r) => r.phase)).toEqual(phases);
      expect(duplicatePhases(journal)).toEqual([]);
    }

    for (const worker of workers) {
      expect(worker.stderr()).not.toContain("SQLITE_BUSY");
    }
  });

  it("streams memory-store events concurrently, reports truncation on trimmed cursors, and disposes handles", async () => {
    const sqlitePath = createTempSqlitePath();
    const worker = await spawnSqliteWorker(sqlitePath, {
      streamMaxLen: 100,
      retainFinishedMs: 400,
    });

    const runId = `sqlite-mem-stream-${randomUUID()}`;
    const published = await worker.localPublish(runId, 130, true);
    expect(published.survivingIds).toHaveLength(100);

    // Read concurrently through both `streamFromRun` and `streamFromStore`
    // (memory event store) from the evicted cursor.
    const [localFramesA, localFramesB, storeFrames] = await Promise.all([
      worker.localStream(runId, published.firstId),
      worker.localStream(runId, published.firstId),
      worker.stream(runId, published.firstId),
    ]);

    const expectedTruncated = {
      data: {
        type: "truncated",
        afterId: published.firstId,
        firstAvailableId: published.survivingIds[0],
      },
    };

    expect(localFramesA[0]).toEqual(expectedTruncated);
    expect(localFramesB[0]).toEqual(expectedTruncated);
    expect(storeFrames[0]).toEqual(expectedTruncated);
    expect(localFramesA.slice(1).map((f) => f.id)).toEqual(
      published.survivingIds,
    );
    expect(storeFrames.slice(1).map((f) => f.id)).toEqual(
      published.survivingIds,
    );

    // Wait past `retainFinishedMs` and verify the RunHandle is disposed.
    await sleep(600);
    expect((await worker.metrics()).localRunCount).toBe(0);
  });
});
