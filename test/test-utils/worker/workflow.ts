import { sql } from "kysely";
import { getConfiguration, getDb } from "../../../src/config/config";
import { INSTANCE_ID } from "../../../src/models/runLease";
import {
  loadCheckpoint,
  saveCheckpoint,
} from "../../../src/models/runCheckpoint";
import { checkpoint } from "../../../src/runs/checkpoint";
import { attachDetachedWorkflow } from "../../../src/runs/detachedWorkflow";
import { runWorkflow } from "../../../src/runs/workflowRun";
import type { RunResumer } from "../../../src/runs/types";
import type { JournalRow, StartRunBody } from "./types";

const JOURNAL_TABLE = "run_stress_journal";

export async function ensureJournal(): Promise<void> {
  await sql
    .raw(
      `create table if not exists ${JOURNAL_TABLE} (
        id bigserial primary key,
        run_id text not null,
        phase text not null,
        owner text not null,
        at text not null
      )`,
    )
    .execute(getDb());
}

/** Record that `phase` finished for `runId` and was checkpointed by this process. */
async function journalPhase(runId: string, phase: string): Promise<void> {
  await sql`
    insert into ${sql.raw(JOURNAL_TABLE)} (run_id, phase, owner, at)
    values (${runId}, ${phase}, ${INSTANCE_ID}, ${new Date().toISOString()})
  `.execute(getDb());
}

export async function readJournal(runId: string): Promise<JournalRow[]> {
  const result = await sql<JournalRow>`
    select phase, owner, at from ${sql.raw(JOURNAL_TABLE)}
    where run_id = ${runId} order by id
  `.execute(getDb());
  return result.rows;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function abortError(runId: string): Error {
  return new Error(`Lease lost for run ${runId}`);
}

/**
 * The workflow under test: a list of phases, each a durable checkpoint.
 *
 * A resume enters at the phase after the checkpointed one, matching the contract
 * `parseCheckpoint` + `WorkflowRunContext` promise. Each checkpoint is awaited
 * through `saveCheckpoint` so the journal row written next is only ever written
 * when that phase's progress is already durable.
 */
async function executePhases(
  runId: string,
  phases: string[],
  stepMs: number,
  leaseSignal: AbortSignal,
  onPhase?: (phase: string) => void,
): Promise<{ completed: string[] }> {
  const existing = await loadCheckpoint(runId);
  const resumeAfter = existing === null ? -1 : phases.indexOf(existing.phase);
  const completed = phases.slice(0, resumeAfter + 1);

  for (let index = resumeAfter + 1; index < phases.length; index++) {
    if (leaseSignal.aborted) throw abortError(runId);
    const phase = phases[index];
    await sleep(stepMs);
    await saveCheckpoint({
      runId,
      snapshot: checkpoint({
        phase,
        state: { completed: [...completed, phase], owner: INSTANCE_ID },
        roundsDone: index + 1,
      }),
    });
    // `saveCheckpoint` filters on `owner` and logs a rejection instead of
    // throwing, so re-read the row and verify both phase and writer identity:
    // if another replica wrote the same phase while this replica was paused,
    // `stored.state.owner` still identifies the real winner.
    const stored = await loadCheckpoint(runId);
    const storedOwner = (stored?.state as { owner?: string } | undefined)
      ?.owner;
    if (stored?.phase !== phase || storedOwner !== INSTANCE_ID) {
      throw abortError(runId);
    }
    completed.push(phase);
    onPhase?.(phase);
    await journalPhase(runId, phase);
  }

  return { completed };
}

/** The registered runner, so a resume goes through the same path production does. */
export function makeResumer(
  name: string,
  running: Map<string, Promise<unknown>>,
): RunResumer {
  return {
    kind: "workflow",
    name,
    adopt: async (row) => {
      // No claim here on purpose: `runWorkflow` claims a resumed run itself and
      // treats a refusal as fatal ("already owned by another process").
      const input = row.input as { phases?: string[]; stepMs?: number } | null;
      const phases = input?.phases ?? ["alpha", "beta", "gamma"];
      const stepMs = input?.stepMs ?? 50;
      const task = runWorkflow(
        { kind: "workflow", query: row.query, resumeRunId: row.id },
        async (ctx) => {
          const { completed } = await executePhases(
            row.id,
            phases,
            stepMs,
            ctx.leaseSignal,
          );
          return { data: { completed }, stopReason: "complete" };
        },
        getConfiguration().logger,
      );
      running.set(row.id, task);
      task.catch((err: unknown) => {
        getConfiguration().logger.warn(
          { err, runId: row.id },
          "[stress] Resume attempt ended",
        );
      });
      await task.catch(() => undefined);
    },
  };
}

/** Start a workflow run in the background and track its completion promise. */
export function startTrackedWorkflow(
  start: StartRunBody,
  running: Map<string, Promise<unknown>>,
): void {
  const detached = start.publishEvents
    ? attachDetachedWorkflow({
        runId: start.runId,
        kind: "workflow",
        log: getConfiguration().logger,
      })
    : undefined;
  const emit = detached?.tee(() => undefined);
  const task = runWorkflow(
    {
      kind: "workflow",
      name: start.name ?? "stress",
      query: "stress",
      input: { phases: start.phases, stepMs: start.stepMs },
      runId: start.runId,
    },
    async (ctx) => {
      const { completed } = await executePhases(
        start.runId,
        start.phases,
        start.stepMs,
        ctx.leaseSignal,
        emit
          ? (phase) => {
              emit({ type: "phase", phase });
            }
          : undefined,
      );
      return { data: { completed }, stopReason: "complete" };
    },
    getConfiguration().logger,
  )
    .then((payload) => {
      detached?.finish({ type: "result", data: payload.data });
      return payload;
    })
    .catch((err: unknown) => {
      detached?.fail();
      throw err;
    });
  running.set(start.runId, task);
  task.catch(() => undefined);
}
