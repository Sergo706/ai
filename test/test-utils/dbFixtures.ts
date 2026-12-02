import type { Kysely, RawBuilder } from "kysely";
import type { Database, RunKind, RunStatus } from "../../src/db/schema";
import { toJson } from "../../src/db/utils";

export interface InsertConversationOverrides {
  userId?: string;
  title?: string | null;
  summary?: string | null;
  throughMessageId?: number | null;
  updatedAt?: string;
}

/** Insert a conversation row and return its generated id. */
export async function insertConversation(
  db: Kysely<Database>,
  overrides: InsertConversationOverrides = {},
): Promise<number> {
  const row = await db
    .insertInto("conversations")
    .values({
      user_id: overrides.userId ?? "u-1",
      title: overrides.title === undefined ? null : overrides.title,
      compacted_summary:
        overrides.summary === undefined ? null : overrides.summary,
      compacted_through_message_id:
        overrides.throughMessageId === undefined
          ? null
          : overrides.throughMessageId,
      ...(overrides.updatedAt !== undefined
        ? { updated_at: overrides.updatedAt }
        : {}),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

/** Insert a message row into a conversation and return its generated id. */
export async function insertMessage(
  db: Kysely<Database>,
  conversationId: number,
  role: string,
  content: string,
): Promise<number> {
  const row = await db
    .insertInto("messages")
    .values({ conversation_id: conversationId, role, content })
    .returning("id")
    .executeTakeFirstOrThrow();
  return row.id;
}

export interface SeedRunArgs {
  id: string;
  kind?: RunKind;
  query?: string;
  userId?: string | null;
  conversationId?: number | null;
  status?: RunStatus;
  owner?: string | null;
  claimedAt?: string | RawBuilder<unknown> | null;
  startedAt?: string | RawBuilder<unknown>;
  finishedAt?: string | RawBuilder<unknown> | null;
  checkpoint?: unknown;
  attempts?: number;
  input?: unknown;
  partial?: unknown;
  error?: string | null;
  stopReason?: string | null;
  messageId?: number | null;
}

/** Seed a `runs` row directly, bypassing the lease protocol. */
export async function seedRun(
  db: Kysely<Database>,
  args: SeedRunArgs,
): Promise<void> {
  await db
    .insertInto("runs")
    .values({
      id: args.id,
      kind: args.kind ?? "workflow",
      query: args.query ?? "q",
      user_id: args.userId ?? null,
      conversation_id: args.conversationId ?? null,
      status: args.status ?? "running",
      owner: args.owner ?? null,
      claimed_at: (args.claimedAt ?? null) as string | null,
      started_at: (args.startedAt ?? new Date().toISOString()) as string,
      finished_at: (args.finishedAt ?? null) as string | null,
      checkpoint: toJson(args.checkpoint ?? null),
      attempts: args.attempts ?? 0,
      input: toJson(args.input ?? null),
      partial: toJson(args.partial ?? null),
      error: args.error ?? null,
      stop_reason: args.stopReason ?? null,
      message_id: args.messageId ?? null,
    })
    .execute();
}

/** Read a single `runs` row by id, throwing if it does not exist. */
export async function readRun(db: Kysely<Database>, id: string) {
  return await db
    .selectFrom("runs")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}
