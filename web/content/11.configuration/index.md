---
title: Configuration
description: Initialize @riavzon/ai once at startup with configuration() to wire databases, Redis, AI clients, logging, and subsystem defaults.
navigation:
  icon: i-lucide-settings
seo:
  title: Runtime Configuration & Setup — Riavzon AI
  description: Configure databases, Redis, AI clients, extractor defaults, and the Run System with configuration() in @riavzon/ai.
---

Call `await` [`configuration(input)`](/api-reference/configuration#configuration) once during server boot before creating agents, querying models, using cache helpers, or starting the Run System. Calling `configuration()` validates every option with Zod, initializes storage and Kysely connections, runs SQL migrations, and caches the resolved [`Configuration`](/api-reference/configuration#configuration-1) for the lifetime of the process.

## Minimal vs. full configuration

Only `db`, `openAiConfig`, and `embeddingConfig` are required. Every other field has a production-sensible default.

::tabs
  :::tabs-item{icon="i-lucide-laptop" label="Minimal (Local SQLite)"}
  ```ts [src/ai-config.ts]
  import OpenAI from "openai";
  import { configuration } from "@riavzon/ai";
  
  await configuration({
    db: "./data/app.db",
    openAiConfig: new OpenAI({ apiKey: process.env.OPENAI_API_KEY }),
    embeddingConfig: {
      dimensions: 1536,
      retrievalModel: "text-embedding-3-small",
      matchingModel: "text-embedding-3-small",
    },
  });
  ```
  :::

  :::tabs-item{icon="i-lucide-server" label="Full Production (Postgres + Redis)"}
  ```ts [src/ai-config.ts]
  import Redis from "ioredis";
  import OpenAI from "openai";
  import { Pool } from "pg";
  import pino from "pino";
  import { configuration } from "@riavzon/ai";
  
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const redis = new Redis(process.env.REDIS_URL!);
  const chatClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const embedClient = new OpenAI({
    apiKey: process.env.EMBED_API_KEY,
    baseURL: process.env.EMBED_BASE_URL,
  });
  
  await configuration({
    db: pool,
    redis,
    openAiConfig: chatClient,
    embeddingConfig: {
      client: embedClient,
      dimensions: 1536,
      retrievalModel: "text-embedding-3-small",
      matchingModel: "text-embedding-3-small",
    },
    logger: pino({ level: "info" }),
    extractor: {
      minContentCharacters: 80,
      timeoutMs: 120_000,
      deadlineMs: 0,
      maxCharacters: Number.POSITIVE_INFINITY,
      disableLocalWhisper: false,
    },
    runs: {
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 15_000,
      registry: {
        retainFinishedMs: 600_000,
      },
      eventStore: {
        maxStreamLen: 5_000,
        ttlSeconds: 3_600,
        blockMs: 15_000,
        replayBatch: 500,
      },
      recovery: {
        sweepIntervalMs: 0, // 0 derives half of leaseTtlMs (minimum 1000 ms)
        maxAdoptPerSweep: 3,
        maxResumeAttempts: 5,
        unclaimedGraceMs: 600_000,
      },
    },
  });
  ```
  :::
::

## `ConfigurationInput` reference

Pass a [`ConfigurationInput`](/api-reference/configuration#configurationinput) object to `configuration()`:

### Core options

::field-group
  :::field{name="db" type="Pool | string" required}
  Either a `pg.Pool` instance (PostgreSQL with `pgvector`) or a local SQLite file path string (automatically enables WAL mode, `synchronous = NORMAL`, `foreign_keys = ON`, loads `sqlite-vec`, and runs migrations).
  :::

  :::field{name="openAiConfig" type="OpenAI" required}
  Any `openai`-compatible SDK client (`chat.completions.create`) used for chat completions, compaction, and structured output repair.
  :::

  :::field{name="embeddingConfig" type="object" required}
  - `dimensions: number` - Vector width; verified on every embedding call and used by the initial migration.
  - `retrievalModel: string` - Model for [`generateEmbedding()`](/rag/embeddings), used for document chunks and RAG search queries.
  - `matchingModel: string` - Model for [`generateMatchingEmbedding()`](/rag/embeddings), used for semantic caching, saved user messages, and chunk deduplication.
  - `client?: OpenAI` - Optional separate OpenAI-compatible client for embeddings. Falls back to your main OpenAI client when omitted.
  - `queryPrefix?: string` - Optional prefix prepended verbatim to search queries in `generateEmbedding(text, "query")` and [`searchDbDocs()`](/rag/vector-search-and-documents) (for example, `"Query: "` for Jina v5 or `"search_query: "` for Nomic Embed). Include any trailing space or newline; empty and whitespace-only values are ignored.
  - `documentPrefix?: string` - Optional prefix prepended verbatim to document chunks in `generateEmbedding(text, "document")` and [`prepareScrape()`](/rag/chunking-and-preparation) (for example, `"Document: "` or `"search_document: "`). Stored `chunkText` and `fullContent` remain unprefixed, and `generateMatchingEmbedding()` ignores both prefixes.
  :::

  :::field{name="redis" type="Redis | 'memory'" default="'memory'"}
  Pass an `ioredis` client to share cached values, generated files, and run streams across replicas. Defaults to an in-memory cache.
  :::

  :::field{name="logger" type="Logger" default="consoleLogger()"}
  Any logger matching [`Logger`](/api-reference/configuration#logger) — a `pino` instance works directly. Use [`consoleLogger({ service: "api" })`](/api-reference/configuration#consolelogger) for structured console bindings.
  :::
::

### Configure `extractor` options (optional)

Set global defaults for the built-in `extractor` tool and standalone URL extraction and summarization helpers under `configuration({ extractor })`:

| Field                    | Type                                                  | Default               | Description                                                                                                                                                                                                               |
| ------------------------ | ----------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ytDlpBin`               | `string`                                              | `undefined`           | Custom path to the `yt-dlp` binary for media extraction.                                                                                                                                                                  |
| `ffmpegBin`              | `string`                                              | `undefined`           | Custom path to the `ffmpeg` binary used to extract the audio track from M4A and MP4 files before `whisper.cpp` transcription. Required for M4A/MP4 attachments, tool media, and MCP media blocks.                          |
| `whisperCppBin`          | `string`                                              | `undefined`           | Custom path to the `whisper.cpp` binary for local transcription. Required for audio and video attachments.                                                                                                                |
| `whisperCppModelPath`    | `string`                                              | `undefined`           | Path to a local `whisper.cpp` GGML model file. Required for audio and video attachments.                                                                                                                                  |
| `whisperCppModelVadPath` | `string`                                              | `undefined`           | Path to the Silero VAD GGML model used for long-form audio chunking. Required for audio and video attachments.                                                                                                            |
| `disableLocalWhisper`    | `boolean`                                             | `false`               | Disables local `whisper.cpp` transcription fallback in the `extractor` tool. It does not affect attachment or MCP audio parsing.                                                                                          |
| `mediaTranscript`        | `"auto" \| "prefer"`                                  | `undefined`           | Default media transcription mode. When omitted, direct audio/video URLs (`.mp3`, `.mp4`, `.wav`, `.m3u8`) and Loom links use `"prefer"`, while standard web pages use `"auto"`.                                           |
| `youtubeTranscript`      | `"auto" \| "web" \| "apify" \| "yt-dlp" \| "no-auto"` | `"auto"`              | Default YouTube transcript resolution strategy.                                                                                                                                                                           |
| `transcriptTimestamps`   | `boolean`                                             | `false`               | Includes timestamps in extracted media transcripts by default.                                                                                                                                                            |
| `minContentCharacters`   | `number`                                              | `80`                  | Treats extracted bodies shorter than this threshold as empty and throws [`ContentTooShortError`](/api-reference/tools#contenttooshorterror).                                                                              |
| `timeoutMs`              | `number`                                              | `120_000`             | Per-URL HTTP and extraction timeout in milliseconds.                                                                                                                                                                      |
| `deadlineMs`             | `number`                                              | `0`                   | Hard wall-clock cap per URL including transcription (`0` disables the cap).                                                                                                                                               |
| `maxCharacters`          | `number`                                              | `Infinity`            | Maximum character count returned downstream.                                                                                                                                                                              |
| `maxTextBytes`           | `number`                                              | `10_485_760` (10 MiB) | Maximum raw byte budget read for direct non-HTML text, Markdown, and JSON fetches.                                                                                                                                        |
| `remoteMediaMaxBytes`    | `number`                                              | `undefined`           | Maximum remote media download size in bytes forwarded as `SUMMARIZE_REMOTE_MEDIA_MAX_BYTES` to `@steipete/summarize-core`.                                                                                                |
| `transcription`          | `object`                                              | `undefined`           | Optional cloud transcription credentials forwarded to `@steipete/summarize-core`: `openaiApiKey`, `groqApiKey`, `geminiApiKey`, `geminiModel`, `deepgramApiKey`, `assemblyaiApiKey`, `elevenlabsApiKey`, and `falApiKey`. |
| `llmMinCharacters`       | `number`                                              | `4_000`               | Minimum characters before [`summarizeWithLlm()`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly) calls the model (shorter bodies pass through untouched).                                            |
| `llmTemperature`         | `number`                                              | `0.2`                 | Sampling temperature for `summarizeWithLlm()` calls (`0`–`2`).                                                                                                                                                            |
| `llmModel`               | `string`                                              | `undefined`           | Default model ID for `summarizeWithLlm()` when `options.model` is omitted.                                                                                                                                                |
| `llmLength`              | `"short" \| "medium" \| "long" \| "xl" \| "xxl"`      | `"medium"`            | Default summary length preset for `summarizeWithLlm()`.                                                                                                                                                                   |

Install `yt-dlp`, `ffmpeg`, and `ffprobe` alongside local `whisper.cpp` or cloud transcription keys when you extract direct audio, video, or Loom URLs. The same `whisperCpp*` settings let agent attachments, tool media, and MCP audio blocks transcribe local uploads; when any of the three whisper paths is missing, those callers skip audio with a warning instead of throwing. Set `ffmpegBin` to the `ffmpeg` binary used for local M4A and MP4 audio extraction; when it is missing, those files are skipped with a warning while other audio still transcribes.

```ts [src/ai-config.ts]
import OpenAI from "openai";
import { configuration } from "@riavzon/ai";

await configuration({
  db: "./app.sqlite",
  openAiConfig: new OpenAI({ apiKey: process.env.OPENAI_API_KEY }),
  embeddingConfig: {
    dimensions: 1536,
    retrievalModel: "text-embedding-3-small",
    matchingModel: "text-embedding-3-small",
  },
  extractor: {
    ytDlpBin: "/usr/local/bin/yt-dlp",
    ffmpegBin: "/usr/local/bin/ffmpeg",
    whisperCppBin: "/usr/local/bin/whisper-cli",
    whisperCppModelPath: "/models/ggml-small.bin",
    whisperCppModelVadPath: "/models/ggml-silero-v6.2.0.bin",
    maxTextBytes: 5 * 1024 * 1024,
    transcription: {
      groqApiKey: process.env.GROQ_API_KEY,
    },
  },
});
```

::note
The `llm*` fields (`llmMinCharacters`, `llmTemperature`, `llmModel`, `llmLength`) apply only to the standalone [`summarizeWithLlm()`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly) and [`withLlmSummary()`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly) helpers. The built-in [`extractor()`](/tools/built-in-tools/extractor) tool never runs LLM summarization on its own.
::

::tip
`@steipete/summarize-core` enforces `remoteMediaMaxBytes` (`SUMMARIZE_REMOTE_MEDIA_MAX_BYTES`) on podcast media downloads. Direct media downloads routed through `yt-dlp` do not enforce this byte cap, so set `extractor.deadlineMs` when you want a strict upper bound on remote video or audio transcription.
::

### `runs` options (optional)

Defaults for leases, in-memory retention, Redis Streams, and crash recovery. Every field can also be overridden at deploy time via its matching `RUNS_*` [environment variable](/configuration/environment-variables).

## Read active config (`getConfiguration`)

Call [`getConfiguration()`](/api-reference/configuration#getconfiguration) anywhere after startup to access the validated, defaulted `Configuration` object:

```ts [src/inspect-config.ts]
import { getConfiguration } from "@riavzon/ai";

const cfg = getConfiguration();
cfg.logger.info({ dims: cfg.embeddingConfig.dimensions }, "AI subsystem ready");
```

## Explore configuration

::card-group
  :::card{icon="i-lucide-terminal" title="Environment Variables" to="/configuration/environment-variables"}
  Reference table for runtime environment overrides covering the run system, extractor, document/file caps, and standalone Whisper CLI.
  :::

  :::card{icon="i-lucide-hard-drive" title="Cache & AI Clients" to="/configuration/cache-and-clients"}
  Reuse the configured OpenAI clients (`aiClients()`) and the shared cache helpers in your own code.
  :::
::
