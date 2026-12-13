# RAG, Ingestion & Storage (`@riavzon/ai`)

## Dialect-Portable Vector Storage

`@riavzon/ai` uses Kysely across both SQLite (`better-sqlite3` + `sqlite-vec`) and PostgreSQL (`pg` + `pgvector`).

- `toVec(vector)` writes a pgvector literal on PostgreSQL and a `Float32Array` buffer on SQLite.
- `getDistance(queryEmbedding)` builds a portable cosine distance expression against the `embedding` column (`embedding <=> $1::vector` on Postgres, `vec_distance_cosine(embedding, $1)` on SQLite).

Tables managed automatically during `configuration()`:

- `conversations` — conversation threads, rolling compaction summaries, timestamps
- `messages` — user/assistant turns, traces, embeddings for semantic cache
- `documents` — deduplicated documents (`content_hash` SHA-256, `user_id`, `title`, `raw_content`)
- `document_chunks` — token-sized chunks + vector embeddings
- `runs` — durable run state, leases (`owner`, `claimed_at`), `input`, `partial`, `checkpoint`

## Chunking & Embeddings

```ts
import {
  chunkByTokens,
  countTokens,
  generateEmbedding,
  generateMatchingEmbedding,
  prepareScrape,
} from "@riavzon/ai";

// Heuristic token counting by default; optionally pass a @huggingface/transformers PreTrainedTokenizer
const tokens = countTokens(markdownText);
const chunks: string[] = chunkByTokens(markdownText, 512, 64);

// Embed queries and chunks using getConfiguration().embeddingConfig
const queryVec = await generateEmbedding("How does lease recovery work?");
const matchVec = await generateMatchingEmbedding(
  "How does lease recovery work?",
);
const chunkVecs = await Promise.all(
  chunks.map((c) => generateEmbedding(c, "document")),
);

// Chunk + embed scraped markdown together with caller-defined metadata
const prepared = await prepareScrape(
  "Run System Guide",
  markdownText,
  { url: "https://example.com/guide" },
  { maxTokens: 512, overlapTokens: 64 },
);
```

- For asymmetric retrieval models (Jina v5, Nomic Embed, E5), set optional `embeddingConfig.queryPrefix` and `embeddingConfig.documentPrefix` verbatim (including any trailing space or newline; empty and whitespace-only values are ignored).

`generateEmbedding(text, "query")` (the default) and `searchDbDocs()` prepend `queryPrefix`; `generateEmbedding(text, "document")` and `prepareScrape()` prepend `documentPrefix` while leaving stored `chunkText` and `fullContent` unprefixed; `generateMatchingEmbedding()` ignores both.

## Ingest Files with Deduplication `saveUploadedScrappedFile` & `savePreparedDocument`

`saveUploadedScrappedFile()` extracts text from binary `.pdf`, `.xlsx`, and `.csv` uploads, hashes content with an owner-scoped SHA-256 hash before embedding to avoid duplicate ingestion per tenant, chunks and embeds via `prepareScrape()`, runs an optional `filter(prepared)` hook (for example `filterAdaptiveChunks()`), and delegates persistence to `savePreparedDocument()` (which stores dense sequential `chunk_index` values `0..n-1` and skips empty filtered documents).

- `extensions` defaults to `[".md", ".txt"]` (matched case-insensitively). Include `".pdf"`, `".xlsx"`, or `".csv"` to ingest binary documents/spreadsheets, or pass `extensions: null` or `"*"` for crawled page titles, URLs, or extensionless MIME-typed `File` uploads.

- Binary `.pdf` uploads use `readPdf()` (configurable via `options.pdf`). Binary `.xlsx` and `.csv` uploads use optional peer `exceljs` via `readXlsxToMarkdown()` / `readCsvToMarkdown()`. When `exceljs` isn't installed, `.xlsx` fails per file, `.csv` warns and falls back to raw UTF-8 text, and all other binary formats decode as UTF-8 only.

- Direct `string` sources (`{ name, data: string }`) bypass binary parsing completely — even with `extensions: "*"` or `null` and `.pdf`/`.xlsx`/`.csv` names — and require no optional peers.

```ts
import {
  filterAdaptiveChunks,
  generateEmbedding,
  savePreparedDocument,
  saveUploadedScrappedFile,
} from "@riavzon/ai";

// Binary PDF/XLSX/CSV buffers or FormData uploads are extracted automatically:
const saved = await saveUploadedScrappedFile(
  [
    { name: "handbook.pdf", data: pdfBuffer },
    { name: "pricing.xlsx", data: xlsxBuffer },
  ],
  userId,
  {
    extensions: [".md", ".txt", ".pdf", ".xlsx", ".csv"],
    pdf: { includeMetadata: true },
  },
);

// Or pass direct strings with extensions: null / "*" (bypasses binary parsers) + filterAdaptiveChunks:
const queryVector = await generateEmbedding("pricing");
const seenVectors: number[][] = [];
const crawled = await saveUploadedScrappedFile(
  [{ name: "Pricing Page", data: markdownText, jsonData: { url } }],
  userId,
  {
    extensions: null,
    prepare: {
      chunkMeta: (_text, index, json) => ({ url: json.url, index }),
    },
    filter: async (prepared) => {
      const filtered = await filterAdaptiveChunks(
        queryVector,
        prepared.chunks,
        seenVectors,
        {
          candidateLimit: 12,
          minCoverage: 0.45,
          duplicateThreshold: 0.88,
          embeddingConcurrency: 6,
        },
      );
      seenVectors.push(...filtered.newMatchingVectors);
      return filtered.acceptedChunks;
    },
  },
);

// Or persist chunks already prepared + filtered elsewhere without re-embedding:
const persisted = await savePreparedDocument(
  {
    title: prepared.title,
    fullContent: prepared.fullContent,
    chunks: prepared.chunks,
  },
  userId,
);
```

## Tenant-Scoped Vector Search, Document Listing & Full Reads

```ts
import {
  generateEmbedding,
  fetchRelevantChunks,
  searchDbDocs,
  listToolDocuments,
  readToolDocument,
} from "@riavzon/ai";

// 1. Vector similarity retrieval scoped to a tenant
const queryVector = await generateEmbedding("refund policy");
const chunks = await fetchRelevantChunks(queryVector, 8, 0, 0.35, userId);

// 2. High-level search helper used by built-in search_db
const results = await searchDbDocs(
  { query: "refund policy", limit: 8, offset: 0, similarity: 0.35 },
  userId,
);

// 3. Paginated metadata listing used by built-in list_documents (newest first)
const listed = await listToolDocuments(userId, { limit: 20, offset: 0 });

// 4. Budget-capped full document read (respects DOCUMENT_* env caps)
const documentId = chunks[0]?.documentId ?? listed.documents[0]?.id;
if (documentId != null) {
  const doc = await readToolDocument(userId, { documentId });
}
```

## Adaptive Chunk Filtering (`filterAdaptiveChunks`)

When combining scraped web pages or noisy multi-source chunks, use `filterAdaptiveChunks()` to score chunks against a query embedding, drop low-coverage noise, and reject near-duplicates (with authority bypass so authoritative sources are preserved):

```ts
import { filterAdaptiveChunks, generateEmbedding } from "@riavzon/ai";

const queryVector = await generateEmbedding(userQuestion);
const existingVectors: number[][] = [];
const filtered = await filterAdaptiveChunks(
  queryVector,
  prepared.chunks,
  existingVectors,
  {
    candidateLimit: 24,
    minCoverage: 0.3,
    duplicateThreshold: 0.9,
    embeddingConcurrency: 4,
  },
);
```

## File Generation & Download Helpers

- **Readers:** `readPdf({ fileBuffer, maxPages?, includeMetadata? })`, `readXlsxToMarkdown(buf)`, `readCsvToMarkdown(buf)`
- **Attachment parsers:** `parseDocuments(files, limits)` for PDF/CSV/XLSX/`text/*`, `parseImagesToB64(images, options)` for validated data URIs, `parseAudioFiles(audios, options)` for whisper.cpp transcripts (always call the returned `cleanup()`), `buffersToFiles(inputs, defaultMime?, names?)`, and `isSupportedDocOrText(bytes)`
- **High-level composition:** `parseFiles(files, options)` returns `ParsedFilePart[]`; `buildUserContent(parts, message)` merges them with the prompt and adds the `[USER MESSAGE]` marker
- **Generators:** `createPdf(...)` (`pdf-lib` + `@pdf-lib/fontkit`), `generateStyledSpreadsheet(...)` (`exceljs`)
- **Serving tool-generated files:** Built-in `pdf_creator` and `create_styled_spreadsheet` return a `fileKey`. Serve downloads from your HTTP route with `readGeneratedFile(fileKey)` (TTL controlled by `AGENT_GENERATED_FILE_TTL`).

## Key SQL Models & Utilities

Use exported models directly when building admin UIs, history sidebars, or custom pipelines:

- Conversations & Messages: `getConversations`, `getMessages`, `loadConversationHistory`, `saveUserMessage` (fourth argument: parsed `parts`), `saveAssistantMessage`, `checkChatSemanticCache`
- Vector math: `calculateCosineSimilarity(a, b)`
- Schema & text helpers: `llmSchemaParser`, `removeThinking`, `removeCodeFence`, `jsonToMarkdown`, `safeUrlProtocol`, `isHttpUrl`
