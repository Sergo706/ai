---
title: Database & Schema
description: Full Kysely schema reference for all five @riavzon/ai tables, automatic PostgreSQL and SQLite migrations, dialect-portable helpers, and querying with your own Kysely<Database> instance.
navigation:
  icon: i-lucide-database
seo:
  title: Database & Schema — Riavzon AI
  description: Explore every column, index, migration, and dialect helper in @riavzon/ai's PostgreSQL (pgvector) and SQLite (sqlite-vec) Database schema.
---

`@riavzon/ai` persists conversations, RAG documents, and durable runs through [Kysely](https://kysely.dev) using one strongly typed [`Database`](/api-reference/database#database) schema that runs identically on **PostgreSQL** (`pgvector`) and **SQLite** (`sqlite-vec`). Calling `await` [`configuration(...)`](/configuration) opens the connection, applies SQLite pragmas (`WAL`, `synchronous = NORMAL`, `foreign_keys = ON`, `sqlite-vec`) when given a path, and runs all built-in migrations automatically.

## Dialect type mapping

Across all five tables, three portable column types adapt automatically to your chosen database engine:

| Logical type | PostgreSQL | SQLite | Read / write helper |
| --- | --- | --- | --- |
| Primary key (`id`) | `serial PRIMARY KEY` | `integer PRIMARY KEY AUTOINCREMENT` | Generated automatically |
| Timestamp | `timestamptz` | `text` (ISO 8601) | [`timestamp()`](/api-reference/database#timestamp) |
| JSON payload | `jsonb` | `text` | [`toJson()`](/api-reference/database#tojson) / [`fromJson()`](/api-reference/database#fromjson) |
| Vector | `vector(<dimensions>)` | `blob` (`Float32Array`) | [`toVec()`](/api-reference/database#tovec) / [`getDistance()`](/api-reference/database#getdistance) |

## Five-table schema reference

### 1. `documents` ([`DocumentsTable`](/api-reference/database#documentstable))

Stores ingested knowledge-base documents, owner-scoped SHA-256 deduplication hashes, optional origin labels, and arbitrary JSON metadata.

| Column | Type | Constraints / defaults | Description |
| --- | --- | --- | --- |
| `id` | Serial / Integer | `PRIMARY KEY` | Document ID referenced by `document_chunks.document_id`. |
| `created_at` | Timestamp | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Insert timestamp. |
| `source` | `varchar(64)` | Nullable | Origin label (such as `"uploaded"` or `"scraped"`), normalized to trimmed lowercase on insert. |
| `partial_meta_data` | JSON | Nullable | Arbitrary document metadata (crawl URL, upstream record ID, author). |
| `user_id` | `varchar(500)` | Nullable | Optional tenant or user owner ID. |
| `raw_content` | `text` | `NOT NULL` | Full extracted or formatted Markdown text. |
| `content_hash` | `varchar(64)` | `NOT NULL UNIQUE` | Owner-scoped SHA-256 content hash used to skip duplicate ingestion. |
| `title` | `text` | `NOT NULL` | Document title or filename. |

### 2. `document_chunks` ([`DocumentChunksTable`](/api-reference/database#documentchunkstable))

Stores token-bounded, embedded slices belonging to a document.

| Column | Type | Constraints / defaults | Description |
| --- | --- | --- | --- |
| `id` | Serial / Integer | `PRIMARY KEY` | Chunk row ID. |
| `created_at` | Timestamp | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Insert timestamp. |
| `document_id` | `integer` | `REFERENCES documents(id) ON DELETE NO ACTION`, nullable | Parent document ID. |
| `chunk_index` | `integer` | `NOT NULL DEFAULT 0` | Dense zero-based position (`0..n-1`) within the document. |
| `chunk_text` | `text` | `NOT NULL` | Chunk text body returned by vector search and chunk paging. |
| `embedding` | Vector | Nullable | Retrieval embedding vector (`retrievalModel`). |

**Indexes:** `document_chunks_document_id_chunk_index_idx` on `(document_id, chunk_index)`, plus PostgreSQL HNSW cosine index `embeddingIndexChunk` on `embedding`.

### 3. `conversations` ([`ConversationsTable`](/api-reference/database#conversationstable))

Stores chat threads and rolling compaction watermarks.

| Column | Type | Constraints / defaults | Description |
| --- | --- | --- | --- |
| `id` | Serial / Integer | `PRIMARY KEY` | Thread ID passed as `conversationId`. |
| `user_id` | `varchar(500)` | `NOT NULL` | Owner user ID enforced on reads. |
| `title` | `varchar(500)` | Nullable | Display title derived from the opening prompt. |
| `compacted_summary` | `text` | Nullable | Rolling summary of messages already folded by compaction. |
| `compacted_through_message_id` | `integer` | Nullable | `messages.id` watermark of the last compacted message. |
| `created_at` | Timestamp | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Thread creation time. |
| `updated_at` | Timestamp | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Last message or compaction write time. |

### 4. `messages` ([`MessagesTable`](/api-reference/database#messagestable))

Stores individual `"user"` and `"assistant"` turns, parsed attachment parts, tool/reasoning traces, and matching embeddings for semantic caching.

| Column | Type | Constraints / defaults | Description |
| --- | --- | --- | --- |
| `id` | Serial / Integer | `PRIMARY KEY` | Message row ID. |
| `conversation_id` | `integer` | `NOT NULL REFERENCES conversations(id)` | Parent conversation ID. |
| `role` | `varchar(50)` | `NOT NULL` | `"user"` or `"assistant"`. |
| `content` | `text` | `NOT NULL` | Raw user prompt or final assistant text. |
| `parts` | JSON (`ParsedFilePart[]`) | Nullable | Parsed attachment parts (extracted `<file>`, `<video_transcript>`, and `image_url` entries) kept separate from the raw prompt in `content`. Added by migration `002_message_parts`. |
| `trace` | JSON ([`MessageTrace`](/api-reference/database#messagetrace)) | Nullable | Assistant reasoning rounds, unredacted tool steps (including optional [`StoredToolStep.parts`](/api-reference/database#storedtoolstep) for tool-returned documents, transcripts, image markers, and persisted images — no migration needed), and any `TraceExtension` fields. |
| `created_at` | Timestamp | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Insert timestamp. |
| `embedding` | Vector | Nullable | Matching embedding (`matchingModel`) on user messages for semantic cache lookups. |
| `tools_used` | JSON (`string[]`) | Nullable | Names of tools invoked during an assistant turn (checked against semantic cache `poisonTools`). |

**Indexes:** PostgreSQL HNSW cosine index `messageEmbeddingIndex` on `embedding` (`m = 16, ef_construction = 64`).

### 5. `runs` ([`RunsTable`](/api-reference/database#runstable))

Stores durable run state, optimistic SQL leases (`owner`, `claimed_at`), versioned workflow checkpoints, and partial outputs.

| Column | Type | Constraints / defaults | Description |
| --- | --- | --- | --- |
| `id` | `varchar(64)` | `PRIMARY KEY` | Caller-generated run UUID. |
| `kind` | `varchar(32)` | `NOT NULL` | [`RunKind`](/api-reference/database#runkind) (`"chat"`, `"workflow"`, or augmented kind). |
| `status` | `varchar(32)` | `NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'aborted', 'failed', 'interrupted'))` | Lifecycle status ([`RunStatus`](/api-reference/database#runstatus)). |
| `conversation_id` | `integer` | `REFERENCES conversations(id) ON DELETE CASCADE`, nullable | Optional conversation link. |
| `message_id` | `integer` | Nullable | Assistant `messages.id` written once a durable chat run finishes. |
| `query` | `text` | `NOT NULL` | User prompt or workflow query. |
| `user_id` | `varchar(500)` | Nullable | Owner user ID. |
| `input` | JSON | Nullable | Serialized workflow inputs (including `name` for resumer matching). |
| `partial` | JSON | Nullable | Partial or final compact output snapshot. |
| `checkpoint` | JSON ([`Checkpoint`](/api-reference/runs#checkpoint-1)) | Nullable | Latest versioned workflow checkpoint envelope. |
| `stop_reason` | `varchar(64)` | Nullable | Recorded termination reason. |
| `error` | `text` | Nullable | Error message when `status` is `"failed"`. |
| `owner` | `varchar(128)` | Nullable | Active [`INSTANCE_ID`](/api-reference/database#instance_id) holding the lease, or `null`. |
| `claimed_at` | Timestamp | Nullable | Last lease heartbeat timestamp written with the database clock. |
| `attempts` | `integer` | `NOT NULL DEFAULT 0` | Number of crash takeovers or manual retries. |
| `started_at` | Timestamp | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Run creation time. |
| `updated_at` | Timestamp | `NOT NULL DEFAULT CURRENT_TIMESTAMP` | Last update time. |
| `finished_at` | Timestamp | Nullable | Terminal completion timestamp. |

**Indexes:** `runs_conversation_idx` on `(conversation_id, started_at)`, `runs_status_idx` on `(status, started_at)`, and `runs_lease_idx` on `(status, claimed_at)`.

## Query with your own `Kysely<Database>` instance

::important
`@riavzon/ai` keeps its internal database handle private — **`getDb` is internal and never exported**. To run custom SQL queries against the package's tables, create your own `new Kysely<Database>(...)` using the same `pg.Pool` or SQLite handle you passed to `configuration()`.
::

```ts [src/custom-query.ts]
import { Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";
import type { Database } from "@riavzon/ai";

// Share one pg.Pool between configuration({ db: pool }) and your own Kysely instance
export const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export const db = new Kysely<Database>({
  dialect: new PostgresDialect({ pool }),
});

export async function countUserDocuments(userId: string): Promise<number> {
  const row = await db
    .selectFrom("documents")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .where("user_id", "=", userId)
    .executeTakeFirstOrThrow();

  return Number(row.count);
}
```

## Use dialect-portable helpers

PostgreSQL (`pgvector` + `jsonb`) and SQLite (`sqlite-vec` float32 blobs + JSON text) encode JSON, vectors, and cosine distance differently. Use the five exported helpers — [`toJson()`](/api-reference/database#tojson), [`fromJson()`](/api-reference/database#fromjson), [`toVec()`](/api-reference/database#tovec), [`getDistance()`](/api-reference/database#getdistance), and [`timestamp()`](/api-reference/database#timestamp) — so your custom Kysely queries stay portable across both engines:

```ts [src/dialect-helpers.ts]
import { sql } from "kysely";
import {
  fromJson,
  getDistance,
  timestamp,
  toJson,
  toVec,
  type MessageTrace,
} from "@riavzon/ai";

// 1. JSON serialization & parsing (safe on both PostgreSQL jsonb and SQLite TEXT)
const serialized: string | null = toJson({ tags: ["billing"] });
const parsed = fromJson<MessageTrace>(rawTraceColumn);

// 2. Vector encoding (pgvector string literal on Postgres, Float32Array blob on SQLite)
const encodedVec = toVec(embeddingVector);

// 3. Cosine distance SQL fragment
const distance = getDistance(queryVector);
const rows = await db
  .selectFrom("document_chunks")
  .select(["id", "chunk_text", sql<number>`1 - (${distance})`.as("similarity")])
  .orderBy(distance, "asc")
  .limit(5)
  .execute();

// 4. ISO 8601 timestamps accepted by both dialects
const nowIso = timestamp();
const oneHourAgoIso = timestamp(-60 * 60 * 1000);
```

## Extend `RunKindRegistry`

The `runs.kind` column uses [`RunKind`](/api-reference/database#runkind) (`keyof RunKindRegistry`, `"chat" | "workflow"` by default). Augment [`RunKindRegistry`](/api-reference/database#runkindregistry) when you add custom run kinds with dedicated recovery resumers:

```ts [src/types/runs.d.ts]
declare module "@riavzon/ai" {
  interface RunKindRegistry {
    ingestion: true;
  }
}

export {};
```

## Automatic migrations

`configuration()` runs built-in migrations automatically and records applied versions in the `@riavzon/ai_migrations` table. Every table and index uses `IF NOT EXISTS`, so calling `configuration()` on every boot or across multiple replicas never causes duplicate-object errors.

::warning
PostgreSQL `vector(<dimensions>)` column widths are set from `embeddingConfig.dimensions` during the initial migration (`001_init`). Configure the exact vector dimensions of your chosen embedding model before running `configuration()` against a fresh database.
::

## Explore database models

::card-group
:::card{title="Conversation Models" icon="i-lucide-messages-square" to="/database/conversation-models"}
List threads, load histories with `messages.parts`, persist turns, save compactions, and query the semantic cache.
:::
:::card{title="Document Models" icon="i-lucide-file-search" to="/database/document-models"}
Ingest files, persist pre-embedded documents, run vector queries, and page full documents.
:::
:::card{title="Run Models" icon="i-lucide-activity" to="/database/run-models"}
Query run history, manage SQL leases and heartbeats, atomically persist chat runs, and save checkpoints.
:::
:::card{title="Database & Models API Reference" icon="i-lucide-book-open" to="/api-reference/database"}
Inspect every exported SQL function signature, parameter table, and Kysely table interface.
:::
::
