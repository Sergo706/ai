import { getDb } from "../config/config";
import type { TraceCollector } from "../chat/traceCollector";
import { dbTimestamp, toJson } from "../db/utils";
import type { TerminalStatus } from "../runs/types";
import { INSTANCE_ID } from "./runLease";

/** What to record for a finished turn. */
export interface PersistChatRunArgs {
  /** The run being completed. */
  runId: string;
  /** Conversation the message belongs to. */
  conversationId: number;
  /** Collected answer text, reasoning and tool steps. */
  trace: TraceCollector;
  /** Names of the tools the turn used. */
  toolsUsed: Iterable<string>;
  /** Final run status to record. */
  status: TerminalStatus;
  /** Failure message, when the turn did not succeed. */
  error?: string;
}

/**
 * Atomically close a running chat row and store its assistant message.
 *
 * The status and owner fence runs first inside one transaction so a losing
 * writer (e.g. a turn finishing after cross-replica `requestAbort`, a non-owner
 * replica, or a concurrent duplicate call) neither overwrites the run nor
 * leaves an orphaned assistant message behind.
 *
 * @param args - The run to complete and what it produced.
 */
export async function persistChatRun(args: PersistChatRunArgs): Promise<void> {
  const { runId, conversationId, trace, toolsUsed, status, error } = args;
  const traceValue = trace.toTrace();

  await getDb()
    .transaction()
    .execute(async (trx) => {
      const claimed = await trx
        .updateTable("runs")
        .set({
          status,
          error: error ?? null,
          partial: toJson({
            text: trace.fullResponse,
            trace: traceValue ?? undefined,
          }),
          finished_at: dbTimestamp(),
        })
        .where("id", "=", runId)
        .where("status", "=", "running")
        .where((eb) =>
          eb.or([eb("owner", "is", null), eb("owner", "=", INSTANCE_ID)]),
        )
        .returning("id")
        .executeTakeFirst();

      if (claimed === undefined || !trace.fullResponse) return;

      const saved = await trx
        .insertInto("messages")
        .values({
          conversation_id: conversationId,
          role: "assistant",
          content: trace.fullResponse,
          tools_used: toJson([...toolsUsed]),
          trace: toJson(traceValue),
        })
        .returning("id")
        .executeTakeFirst();

      if (saved !== undefined) {
        await trx
          .updateTable("runs")
          .set({ message_id: saved.id })
          .where("id", "=", runId)
          .execute();
      }
    });
}
