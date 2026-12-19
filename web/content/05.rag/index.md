---
title: RAG & Vector Search
description: Chunk, embed, ingest, and search knowledge documents across PostgreSQL (pgvector) and SQLite (sqlite-vec) using @riavzon/ai.
navigation:
  icon: i-lucide-search
seo:
  title: RAG & Vector Search — Riavzon AI
  description: Configure embeddings, token-aware chunking, deduplicated ingestion, and semantic vector search in @riavzon/ai.
---

`@riavzon/ai` ships a complete Retrieval-Augmented Generation (RAG) stack that works identically against PostgreSQL (`pgvector`) and SQLite (`sqlite-vec`). Every stage — from raw Markdown ingestion to hybrid retrieval and adaptive deduplication — is exported as a standalone building block so you can plug it into [`createAgent()`](/agents) via `search_db`, `list_documents`, and `get_document` or call it directly inside your own AI pipelines.

## RAG data flow

The diagram below shows how documents move from raw text to indexed vectors and search results:

```text [Pipeline Overview]
Raw Markdown / Files
  │
  ├─► prepareScrape()               Token-aware chunking + retrievalModel embeddings
  │     └─► saveUploadedScrappedFile()  SHA-256 content-hash dedupe + batch SQL insert
  │
  ├─► Document Search
  │     ├─► searchDbDocs()          Zod-validated search using retrievalModel
  │     └─► fetchRelevantChunks()   Top-K vector search using retrievalModel vectors
  │
  └─► Matching & Deduplication
        └─► generateMatchingEmbedding()  matchingModel vectors
              ├─► filterAdaptiveChunks() Relevance scoring + near-duplicate filtering
              └─► tryCachedReply()       Semantic cache lookup on saved user messages
```

## Two-model embedding support

Many embedding families (such as Jina v5, Nomic, and Voyage) ship separate models for document search and text matching. Configure both in [`configuration()`](/configuration). For asymmetric retrieval models that expect task prefixes, set optional `queryPrefix` and `documentPrefix` on `embeddingConfig` so [`prepareScrape()`](/rag/chunking-and-embeddings) and [`searchDbDocs()`](/rag/ingestion-and-search) apply them automatically:

```ts [src/ai-config.ts]
import OpenAI from "openai";
import { configuration } from "@riavzon/ai";

await configuration({
  openAiConfig: new OpenAI({ apiKey: process.env.OPENAI_API_KEY! }),
  db: "./app.sqlite",
  embeddingConfig: {
    retrievalModel: "text-embedding-3-small", // Document chunks and RAG search queries
    matchingModel: "text-embedding-3-small", // Semantic cache, user messages, and chunk dedupe
    dimensions: 1536, // Verified on every embedding call
    // Optional for asymmetric retrieval models (include trailing space or newline):
    // queryPrefix: "Query: ",
    // documentPrefix: "Document: ",
  },
});
```

Both [`generateEmbedding()`](/rag/chunking-and-embeddings) and [`generateMatchingEmbedding()`](/rag/chunking-and-embeddings) check that the returned vector matches `embeddingConfig.dimensions` and throw on a mismatch.

::caution
Do not mix `retrievalModel` and `matchingModel` vectors. They serve different tasks, not the document and query sides of the same search:

- Use `generateEmbedding()` (`retrievalModel`) for document chunks **and** document search queries ([`fetchRelevantChunks()`](/rag/ingestion-and-search), [`filterAdaptiveChunks()`](/rag/adaptive-filtering)).
- Use `generateMatchingEmbedding()` (`matchingModel`) only for chat semantic caching, saved user messages, and chunk deduplication.

If you configure two different models, comparing their vectors will not throw — even at the same `dimensions`. It will silently return meaningless similarity scores.
::

::note
If your database already contains embeddings and you change `embeddingConfig.dimensions`, you must recreate the vector columns (`document_chunks.embedding`, `messages.embedding`) and re-embed existing records.
::

## Connect RAG to an agent

Enable the built-in `search_db`, `list_documents`, and `get_document` tools on any `createAgent()` instance so the model can search ingested documents, browse a user's stored files, and read complete files by `documentId`:

```ts [src/rag-agent.ts]
import { createAgent, searchDb } from "@riavzon/ai";

export const docsAgent = await createAgent({
  model: { model: "gpt-4o-mini" },
  systemInstructions:
    "Answer questions using search_db. Use list_documents to inspect available files, and call get_document when you need full context.",
  tools: {
    common: [
      // Scope vector search per user (omit override for a shared knowledge base)
      {
        name: "search_db",
        cache: { ttl: 3600, scoped: true },
        make: (ctx) => searchDb(ctx.userId),
      },
      "list_documents",
      "get_document",
    ],
  },
});
```

Both `list_documents` and `get_document` automatically scope reads to `ctx.userId`. Override `search_db` with `make: (ctx) =>` [`searchDb(ctx.userId)`](/tools/built-in-tools/search-db) and `cache: { ttl: 3600, scoped: true }` whenever you want strict per-user tenant isolation.

## Explore the RAG modules

::card-group
:::card
---

icon: i-lucide-scissors
title: Chunking & Embeddings
to: /rag/chunking-and-embeddings
---

Generate vectors with `generateEmbedding()` / `generateMatchingEmbedding()`, slice text with `chunkByTokens()`, and format scrapes via `prepareScrape()`.
:::

:::card
---

icon: i-lucide-database-zap
title: Ingestion & Vector Search
to: /rag/ingestion-and-search
---

Persist files with `saveUploadedScrappedFile()` and retrieve matching chunks with `fetchRelevantChunks()` and `searchDbDocs()`.
:::

:::card
---

icon: i-lucide-filter
title: Adaptive Chunk Filtering
to: /rag/adaptive-filtering
---

Score freshly scraped chunks against a query and drop near-duplicates before inserting using `filterAdaptiveChunks()`.
:::

:::card
---

icon: i-lucide-workflow
title: End-to-End RAG Recipes
to: /rag/end-to-end-rag-recipes
---

Complete upload-to-chat multi-tenant RAG endpoints and crawl-filter-persist ingestion loops.
:::
::
