---
title: RAG & Vector Search
description: Chunk, embed, ingest, and search knowledge documents across PostgreSQL (pgvector) and SQLite (sqlite-vec) using @riavzon/ai.
navigation:
  icon: i-lucide-search
seo:
  title: RAG & Vector Search — Riavzon AI
  description: Configure embeddings, token-aware chunking, deduplicated ingestion, and semantic vector search in @riavzon/ai.
---

`@riavzon/ai` ships a Retrieval-Augmented Generation (RAG) stack that runs identically against PostgreSQL (`pgvector`) and SQLite (`sqlite-vec`). Every stage — from raw file ingestion to vector retrieval and adaptive deduplication — is exported as a standalone building block that works both inside [`createAgent()`](/agents) and in your own pipelines.

## RAG data flow

```text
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

## Two-model embedding model

Many embedding families (such as Jina v5, Nomic, and Voyage) ship separate models for document retrieval and symmetric text matching. Configure both models once inside [`configuration()`](/configuration):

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
  },
});
```

::caution
Do not compare vectors produced by [`generateEmbedding()`](/rag/embeddings) (`retrievalModel`) against vectors from [`generateMatchingEmbedding()`](/rag/embeddings) (`matchingModel`). When the two models differ, vector math does not throw — even at matching `dimensions` — it silently returns bad similarity scores.
::

## Connect RAG to an agent

Enable `search_db`, `list_documents`, and `get_document` on [`createAgent()`](/agents) so the model can search ingested documents, browse a user's files, and read complete documents by `documentId`:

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

Both [`list_documents`](/tools/built-in-tools/list-documents) and [`get_document`](/tools/built-in-tools/get-document) scope reads to `ctx.userId` automatically. Override `search_db` with `make: (ctx) =>` [`searchDb(ctx.userId)`](/tools/built-in-tools/search-db) and `cache: { ttl: 3600, scoped: true }` whenever you need per-user tenant isolation.

## Explore the RAG modules

::card-group
:::card{title="Embeddings" icon="i-lucide-sparkles" to="/rag/embeddings"}
Generate validated retrieval and matching vectors, configure separate embedding clients, and apply asymmetric prefixes.
:::
:::card{title="Chunking & Preparation" icon="i-lucide-scissors" to="/rag/chunking-and-preparation"}
Slice long documents with `chunkByTokens()` and batch-prepare embedded chunks via `prepareScrape()`.
:::
:::card{title="Document Ingestion" icon="i-lucide-upload" to="/rag/ingestion"}
Ingest Markdown, PDF, XLSX, and CSV uploads with SHA-256 deduplication using `saveUploadedScrappedFile()` and `savePreparedDocument()`.
:::
:::card{title="Vector Search & Documents" icon="i-lucide-database-zap" to="/rag/vector-search-and-documents"}
Query chunks with `searchDbDocs()` and `fetchRelevantChunks()`, and browse or read stored files directly.
:::
:::card{title="Adaptive Chunk Filtering" icon="i-lucide-filter" to="/rag/adaptive-filtering"}
Score freshly scraped chunks against a query and reject near-duplicates with `filterAdaptiveChunks()`.
:::
:::card{title="Multi-Tenant RAG Server Example" icon="i-lucide-code" to="/examples/multi-tenant-rag-server"}
Inspect a complete upload-to-chat server and crawl-filter-persist pipeline.
:::
::
