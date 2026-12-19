---
title: Utilities
description: Standalone helpers for JSON parsing, token sizing, file handling, URL extraction, and vector math.
navigation:
  icon: i-lucide-wrench
seo:
  title: Standalone Utilities & Helpers — Riavzon AI
  description: Standalone helpers exported by @riavzon/ai for structured output parsing, token counting, document files, URL extraction, and vector math.
---

Even if you never use [`createAgent()`](/agents) or [`AgenticWorkflowLoop`](/workflow-agents), `@riavzon/ai` exports its core utility toolkit at the package root so you can reuse battle-tested AI building blocks inside any OpenAI-compatible client or Node.js backend.

## Utility categories at a glance

| Module                       | Exports                                                                                                                                       | Use case                                                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Schema parsing & repair**  | [`llmSchemaParser`](/utilities/schema-and-text), [`removeThinking`](/utilities/schema-and-text), [`removeCodeFence`](/utilities/schema-and-text) | Validate untrusted LLM JSON against Zod schemas with automatic error-guided repair loops; strip `<think>` blocks and Markdown fences.              |
| **Tokens & text**            | [`countTokens`](/utilities/schema-and-text), [`chunkByTokens`](/utilities/schema-and-text), [`estimateMessageTokens`](/utilities/schema-and-text), [`estimateMessagesTokens`](/utilities/schema-and-text), [`estimateTextTokens`](/utilities/schema-and-text), [`jsonToMarkdown`](/utilities/schema-and-text), [`fingerprintQuery`](/utilities/schema-and-text) | Budget context windows, chunk documents with overlap, render arbitrary JSON payloads as clean LLM-readable Markdown, and normalize search intents. |
| **URL extraction & summaries** | [`extractWithSummarize`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly), [`extractManyWithSummarize`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly), [`summarizeWithLlm`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly), [`withLlmSummary`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly) | Extract Markdown, raw text, or media transcripts from URLs and optionally summarize long pages with an LLM.                                        |
| **URL safety**                 | [`safeUrlProtocol`](/utilities/schema-and-text), [`isHttpUrl`](/utilities/schema-and-text) | Validate user- or model-supplied URLs safely without throwing.                                                                                     |
| **PDF & spreadsheets**       | [`readPdf`](/utilities/files-and-vectors), [`createPdf`](/utilities/files-and-vectors), [`readXlsxToMarkdown`](/utilities/files-and-vectors), [`readCsvToMarkdown`](/utilities/files-and-vectors), [`generateStyledSpreadsheet`](/utilities/files-and-vectors) | Extract Markdown from PDF/XLSX/CSV uploads and create styled downloadable PDFs and Excel/CSV reports.                                              |
| **Attachment parsers**       | [`parseDocuments`](/utilities/file-parsers), [`parseImagesToB64`](/utilities/file-parsers), [`parseAudioFiles`](/utilities/file-parsers), [`buffersToFiles`](/utilities/file-parsers), [`isSupportedDocOrText`](/utilities/file-parsers) | Turn uploaded documents, images, and audio into provider-ready text, data URIs, and transcripts.                                                   |
| **Generated file downloads** | [`fileKey`](/utilities/files-and-vectors), [`readGeneratedFile`](/utilities/files-and-vectors) | Serve binary files created by `pdf_creator` or `create_styled_spreadsheet` over HTTP with ready-to-use `Content-Disposition` headers.              |
| **Streaming & vectors**      | [`framesToStream`](/sse), [`calculateCosineSimilarity`](/utilities/files-and-vectors) | Convert an `AsyncIterable` of [`SseFrame`](/api-reference#sseframe) to SSE streams and compute cosine similarity between dense vectors. |

## Explore utilities

::card-group
:::card
---

icon: i-lucide-braces
title: Schema Parsing & Text Helpers
to: /utilities/schema-and-text
---

Parse and self-repair LLM JSON, estimate token counts, render JSON as Markdown, and validate URLs.
:::

:::card
---

icon: i-lucide-file-spreadsheet
title: Files, Spreadsheets & Vectors
to: /utilities/files-and-vectors
---

Read/create PDFs and Excel/CSV files, serve generated files via `readGeneratedFile()`, and compute similarity with `calculateCosineSimilarity()`.
:::

:::card
---

icon: i-lucide-file-search
title: Attachment Parsers
to: /utilities/file-parsers
---

Parse documents, encode images, transcribe audio with whisper.cpp, and wrap raw bytes as `File` objects.
:::

:::card
---

icon: i-lucide-globe
title: URL Extraction & Summarization
to: /tools/built-in-tools/extractor#extract-and-summarize-urls-directly
---

Extract web pages, plain-text endpoints, and media transcripts directly, with optional LLM summarization and typed error classes.
:::
::
