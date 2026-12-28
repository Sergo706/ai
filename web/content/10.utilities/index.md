---
title: Utilities
description: Standalone helpers for JSON parsing, token sizing, file handling, URL extraction, and vector math.
navigation:
  icon: i-lucide-toolbox
seo:
  title: Standalone Utilities & Helpers — Riavzon AI
  description: Standalone helpers exported by @riavzon/ai for structured output parsing, token counting, document files, URL extraction, and vector math.
---

Even if you never use [`createAgent()`](/agents) or [`AgenticWorkflowLoop`](/workflow-agents), `@riavzon/ai` exports its core utility toolkit at the package root so you can reuse battle-tested AI building blocks inside any OpenAI-compatible client or Node.js backend.

## Utility categories at a glance

| Module | Exports | Use case |
| --- | --- | --- |
| **Schema parsing & repair** | [`llmSchemaParser`](/utilities/schema-parsing), [`removeThinking`](/utilities/schema-parsing), [`removeCodeFence`](/utilities/schema-parsing) | Validate untrusted LLM JSON against Zod schemas with automatic error-guided repair loops; strip `<think>` blocks and Markdown fences. |
| **Tokens, text & URLs** | [`countTokens`](/utilities/text-tokens-and-urls), [`chunkByTokens`](/utilities/text-tokens-and-urls), [`estimateMessageTokens`](/utilities/text-tokens-and-urls), [`estimateMessagesTokens`](/utilities/text-tokens-and-urls), [`estimateTextTokens`](/utilities/text-tokens-and-urls), [`estimateNonTextPartTokens`](/utilities/text-tokens-and-urls), [`estimateToolDefinitionsTokens`](/utilities/text-tokens-and-urls), [`truncateTextByTokens`](/utilities/text-tokens-and-urls), [`jsonToMarkdown`](/utilities/text-tokens-and-urls), [`fingerprintQuery`](/utilities/text-tokens-and-urls), [`safeUrlProtocol`](/utilities/text-tokens-and-urls), [`isHttpUrl`](/utilities/text-tokens-and-urls) | Budget context windows and chunk documents. Truncate oversized payloads and render JSON as Markdown. Normalize queries and validate URLs safely. |
| **URL extraction & summaries** | [`extractWithSummarize`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly), [`extractManyWithSummarize`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly), [`summarizeWithLlm`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly), [`withLlmSummary`](/tools/built-in-tools/extractor#extract-and-summarize-urls-directly) | Extract Markdown, raw text, or media transcripts from URLs and optionally summarize long pages with an LLM. |
| **PDF & spreadsheets** | [`readPdf`](/utilities/files-and-vectors), [`createPdf`](/utilities/files-and-vectors), [`readXlsxToMarkdown`](/utilities/files-and-vectors), [`readCsvToMarkdown`](/utilities/files-and-vectors), [`generateStyledSpreadsheet`](/utilities/files-and-vectors) | Extract Markdown from PDF/XLSX/CSV uploads and create styled downloadable PDFs and Excel/CSV reports. |
| **Binary file parsers** | [`parseDocuments`](/utilities/file-parsers), [`parseImagesToB64`](/utilities/file-parsers), [`parseAudioFiles`](/utilities/file-parsers), [`WhisperCliRunner`](/utilities/file-parsers), [`buffersToFiles`](/utilities/file-parsers), [`isSupportedDocOrText`](/utilities/file-parsers) | Turn uploaded documents, images, audio, and MP4 video into provider-ready text, data URIs, and transcripts. |
| **Generated file downloads** | [`fileKey`](/utilities/files-and-vectors), [`readGeneratedFile`](/utilities/files-and-vectors) | Serve binary files created by `pdf_creator` or `create_styled_spreadsheet` over HTTP with ready-to-use `Content-Disposition` headers. |
| **Streaming & vectors** | [`framesToStream`](/sse/streaming-agents-workflows-and-custom-data), [`calculateCosineSimilarity`](/utilities/files-and-vectors) | Convert any `AsyncIterable<SseFrame>` to SSE streams and compute cosine similarity between dense vectors. |

## Explore utilities

::card-group
:::card{title="Schema Parsing" icon="i-lucide-braces" to="/utilities/schema-parsing"}
Validate and self-repair untrusted LLM JSON with `llmSchemaParser()` and strip `<think>` blocks or code fences.
:::
:::card{title="Text, Tokens & URLs" icon="i-lucide-type" to="/utilities/text-tokens-and-urls"}
Estimate token budgets, chunk long text, render JSON to Markdown, fingerprint search intents, and validate URLs.
:::
:::card{title="Documents & Vectors" icon="i-lucide-file-spreadsheet" to="/utilities/files-and-vectors"}
Read and create PDFs and Excel/CSV files, serve generated files via `readGeneratedFile()`, and compute cosine similarity.
:::
:::card{title="Binary File Parsers" icon="i-lucide-file-search" to="/utilities/file-parsers"}
Parse documents, encode images, transcribe audio and MP4 video with `whisper-cli`, and wrap raw bytes as `File` objects.
:::
:::card{title="URL Extraction & Summarization" icon="i-lucide-globe" to="/tools/built-in-tools/extractor#extract-and-summarize-urls-directly"}
Extract web pages, plain-text endpoints, and media transcripts directly with optional LLM summarization.
:::
:::card{title="Utilities API Reference" icon="i-lucide-book-open" to="/api-reference/utilities"}
Inspect every exported utility signature, constant, and TypeScript interface.
:::
::
