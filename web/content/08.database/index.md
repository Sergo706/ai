---
title: Database & Models
description: Type-safe Kysely schema, automatic migrations, dialect-portable helpers (PostgreSQL + SQLite), and low-level data models for conversations, RAG documents, and runs.
navigation:
  icon: i-lucide-database
seo:
  title: Database & Models — Riavzon AI
  description: Explore @riavzon/ai's Kysely Database schema (documents, document_chunks, conversations, messages, runs), dialect helpers, and standalone model functions.
---

`@riavzon/ai` manages persistence through [Kysely](https://kysely.dev) with one strongly typed [`Database`](/api-reference#database) schema that runs on both **PostgreSQL** (`pgvector`) and **SQLite** (`sqlite-vec`). Calling `await` [`configuration(...)`](/configuration) connects to your database, applies SQLite pragmas (`WAL`, `synchronous = NORMAL`, `foreign_keys = ON`, `sqlite-vec`) when given a file path, and runs the built-in schema migrations automatically.

## Schema overview

The `Database` interface exports five tables covering RAG storage, chat threads, and durable runs:

| Table             | Purpose                                                                        | Key columns                                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `documents`       | Ingested knowledge documents, with an optional origin label and JSON metadata.  | `id`, `user_id`, `title`, `source`, `partial_meta_data`, `raw_content`, `content_hash`, `created_at`                                                                                                                |
| `document_chunks` | Token-bounded embedded chunks pointing to `documents.id`.                      | `id`, `document_id`, `chunk_index`, `chunk_text`, `embedding`, `created_at`                                                                                                                                         |
| `conversations`   | Chat threads plus rolling compaction watermarks.                               | `id`, `user_id`, `title`, `compacted_summary`, `compacted_through_message_id`, `created_at`, `updated_at`                                                                                                           |
| `messages`        | Individual `"user"` and `"assistant"` turns with optional traces, embeddings, and parsed attachment parts. | `id`, `conversation_id`, `role`, `content`, `parts`, `trace`, `embedding`, `tools_used`, `created_at`                                                                                                                        |
| `runs`            | Durable run state, SQL leases, checkpoints, and partial outputs.               | `id`, `kind`, `status`, `conversation_id`, `message_id`, `query`, `user_id`, `input`, `partial`, `checkpoint`, `stop_reason`, `error`, `owner`, `claimed_at`, `attempts`, `started_at`, `updated_at`, `finished_at` |

### Storing parsed attachment parts

`messages.content` always holds the caller's raw prompt. Parsed attachments live in `messages.parts`, a nullable JSON column on both dialects. Keeping them separate means the prompt stays searchable and the embedding is computed from the question, while the model still receives the full multimodal payload on replay.

- `parts` is a [`ParsedFilePart[]`](/api-reference#parsedfilepart): `{ type: "text", text }` for extracted documents and transcripts, or `{ type: "image_url", image_url: { url, detail } }` for images.
- `content` is exactly the text the user typed. The provider payload is built on read with [`buildUserContent(parts, content)`](/agents/attachments).
- `null` means the turn carried no attachments. Rows written before the column existed are also `null` and replay as text-only.

The built-in schema migration adds the column safely on existing databases. [`saveUserMessage()`](/database/models) writes it for agent turns; use the same column when you persist custom turns:

```ts [src/save-turn.ts]
import { buildUserContent, parseFiles, saveUserMessage } from "@riavzon/ai";

const parts = await parseFiles([{ type: "image", source: chartUrl }]);
await saveUserMessage(conversationId, "What changed this quarter?", embedding, parts);

// On replay, rebuild what the model saw
const content = buildUserContent(parts, "What changed this quarter?");
```

::note
`messages.parts` stores attachment output only, never the user's prompt. If you put the prompt inside `parts`, every replay would include it twice — once from the part and once from `content`.
::

### Storing document source and metadata

Two nullable `documents` columns record where a document came from and any JSON you want to keep with it:

- `source` is a `varchar(64)` label such as `"uploaded"` or `"scraped"`. [`searchDbDocs()`](/rag/ingestion-and-search) trims and lowercases the filter to match stored labels case-insensitively, while [`fetchRelevantChunks()`](/rag/ingestion-and-search) compares with exact SQL equality (`=`).
- `partial_meta_data` is `jsonb` on PostgreSQL and `text` on SQLite. Insert it through [`toJson()`](/api-reference#tojson) and read it back with [`fromJson()`](/api-reference#fromjson), the same helpers every other JSON column uses.

[`saveUploadedScrappedFile()`](/rag/ingestion-and-search) and [`savePreparedDocument()`](/rag/ingestion-and-search) write both columns for you. When you write your own query, pass them the same way:

```ts [src/insert-document.ts]
import { createHash } from "node:crypto";
import { toJson } from "@riavzon/ai";
import type { Kysely } from "kysely";
import type { Database } from "@riavzon/ai";

export async function storePricingDocument(
  db: Kysely<Database>,
  markdown: string,
): Promise<void> {
  await db
    .insertInto("documents")
    .values({
      title: "Enterprise Pricing",
      raw_content: markdown,
      content_hash: createHash("sha256").update(markdown).digest("hex"),
      user_id: "user_42",
      source: "scraped",
      partial_meta_data: toJson({ url: "https://docs.acme.com/pricing" }),
    })
    .execute();
}
```

::note
Both columns are nullable so documents ingested before they existed keep working. A `null` source means "not recorded", which is why searches that filter by `source` skip those rows.
::

### Querying with your own typed `Kysely<Database>` instance

Because `@riavzon/ai` exports the full [`Database`](/api-reference#database) interface along with each individual table interface, you can pass the same `pg.Pool` or SQLite handle to your own `Kysely<Database>` instance for custom application queries:

```ts [src/custom-query.ts]
import { Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";
import type { Database } from "@riavzon/ai";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });

export async function countUserDocuments(userId: string): Promise<number> {
  const row = await db
    .selectFrom("documents")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .where("user_id", "=", userId)
    .executeTakeFirstOrThrow();

  return Number(row.count);
}
```

### Extending `RunKindRegistry`

The `runs.kind` column is typed as [`RunKind`](/api-reference#runkind) (`keyof RunKindRegistry`, `"chat" | "workflow"` by default). Augment [`RunKindRegistry`](/api-reference#runkindregistry) if you add custom run kinds with dedicated resumer strategies:

```ts [src/types/runs.d.ts]
declare module "@riavzon/ai" {
  interface RunKindRegistry {
    ingestion: true;
  }
}

export {};
```

## Dialect-portable helpers

PostgreSQL (`pgvector` + `jsonb`) and SQLite (`sqlite-vec` float32 blobs + JSON text) encode vectors, JSON columns, and cosine distances differently. Use `toJson()`, `fromJson()`, [`toVec()`](/api-reference#tovec), [`getDistance()`](/api-reference#getdistance), and [`timestamp()`](/api-reference#timestamp) in custom Kysely queries so your code stays 100% portable across both dialects:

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

// 1. JSON serialization / deserialization (safe on both jsonb and TEXT columns)
const serialized: string | null = toJson({ tags: ["billing"] });
const parsed = fromJson<MessageTrace>(rawTraceColumn);

// 2. Vector encoding (pgvector string literal on Postgres, Float32Array blob on SQLite)
const encodedVec = toVec(embeddingVector);

// 3. Cosine distance SQL fragment (`embedding <=> $vec::vector` vs `vec_distance_cosine(...)`)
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

## Automatic migrations

`configuration()` runs migrations automatically on startup and records applied versions in `@riavzon/ai_migrations`, so later boots skip already-applied migrations:

- **PostgreSQL**: Enables the `vector` extension, sizes vector columns from `embeddingConfig.dimensions`, and creates HNSW cosine indexes on `document_chunks.embedding` and `messages.embedding`.
- **Both dialects**: Creates B-tree indexes on document chunks and run lookup columns (`conversation_id`, `status`, and lease timestamps), and adds `messages.parts` for parsed attachments.

Every table and index is created with `IF NOT EXISTS`, so running the migrator twice against the same database leaves it unchanged. You can call `configuration()` again on every boot, or point several services at one database, without a duplicate-object failure.

::warning
PostgreSQL vector column widths are set from `embeddingConfig.dimensions` during the initial migration. Configure the exact dimensions of your chosen embedding model before running `configuration()` against a fresh database.
::

## Next steps

::card-group
:::card
---

icon: i-lucide-table
title: Model Reference
to: /database/models
---

Browse every exported data-access function for conversations, RAG documents, semantic caching, and durable runs.
:::
::
