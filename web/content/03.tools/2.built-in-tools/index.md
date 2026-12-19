---
title: Built-in Tools
description: Enable and override the nine built-in tools shipped with @riavzon/ai, plus standalone URL extraction and summarization helpers.
navigation:
  title: Overview
  icon: i-lucide-box
seo:
  title: Built-in Tools — Riavzon AI
  description: Overview of the nine built-in tools in @riavzon/ai, their default policies, optional peer dependencies, and standalone extraction helpers.
---

`@riavzon/ai` ships nine built-in tools that you can enable by name in [`createAgent({ tools: { common: [...] } })`](/agents). Optional peer dependencies load on first call, and none of the nine tools inject hidden prompts or make LLM calls on their own.

## Compare defaults

| Tool ([`CommonToolName`](/api-reference#commontoolname))                       | Optional peer(s)              | Default cache                                    | Concurrency | `emitResult` |
| ------------------------------------------------------------------------------ | ----------------------------- | ------------------------------------------------ | ----------- | ------------ |
| [`calculator`](/tools/built-in-tools/calculator)                               | `mathjs`                      | None                                             | Unbounded   | `"preview"`  |
| [`get_current_datetime`](/tools/built-in-tools/get-current-datetime)           | None                          | None                                             | Unbounded   | `"preview"`  |
| [`currencies_convertor`](/tools/built-in-tools/currencies-convertor)           | `easy-currencies`             | `21600s` (6h), global                            | Unbounded   | `"preview"`  |
| [`search_db`](/tools/built-in-tools/search-db)                                 | None                          | `3600s` (1h), global                             | Unbounded   | `"none"`     |
| [`list_documents`](/tools/built-in-tools/list-documents)                       | None                          | None                                             | Unbounded   | `"none"`     |
| [`get_document`](/tools/built-in-tools/get-document)                           | None                          | `3600s` (1h), scoped per `userId`                | Unbounded   | `"none"`     |
| [`extractor`](/tools/built-in-tools/extractor)                                 | `@steipete/summarize-core`    | Built-in per-URL cache (default `86400s`)        | `3`         | `"none"`     |
| [`pdf_creator`](/tools/built-in-tools/pdf-creator)                             | `pdf-lib`, `@pdf-lib/fontkit` | Cached by args (`AGENT_GENERATED_FILE_TTL`, 24h) | `2`         | `"preview"`  |
| [`create_styled_spreadsheet`](/tools/built-in-tools/create-styled-spreadsheet) | `exceljs`                     | Cached by args (`AGENT_GENERATED_FILE_TTL`, 24h) | `2`         | `"preview"`  |

## Enable and override a tool

Pass bare names for package defaults, or pass a [`CommonToolEntry`](/api-reference#commontoolentry) object to adjust policy options or supply a custom `make` factory. `cache` and `stream` merge shallowly with the defaults, duplicate entries keep the last one, and tools resolve in a stable built-in order.

```ts [src/common-tools.ts]
import { createAgent, extractor, searchDb } from "@riavzon/ai";

export const agent = await createAgent({
  model: { model: "gpt-4o-mini" },
  systemInstructions: "Help the user research documents and web pages.",
  tools: {
    common: [
      "calculator",
      "get_current_datetime",
      {
        name: "search_db",
        cache: { ttl: 1800, scoped: true },
        make: (ctx) => searchDb(ctx.userId),
      },
      {
        name: "extractor",
        concurrency: 2,
        onConfirm: async (args) =>
          Array.isArray(args.urls) &&
          args.urls.every(
            (url) => typeof url === "string" && url.startsWith("https://"),
          ),
        make: () => extractor(true, 25_000),
      },
    ],
  },
});
```

## Use outside `createAgent()`

Call [`resolveCommonTools()`](/api-reference#resolvecommontools) to get [`ToolSpec[]`](/api-reference#toolspec) with defaults applied, or [`buildToolDefinitions()`](/api-reference#buildtooldefinitions) for raw OpenAI `ChatCompletionTool[]` schemas. Every tool's factory and exported Zod schema is documented on its dedicated page.

```ts [src/manual-common-tools.ts]
import { buildToolDefinitions, buildToolRegistry, resolveCommonTools } from "@riavzon/ai";

const specs = resolveCommonTools(["calculator", "get_current_datetime"]);
const registry = buildToolRegistry({ userId: "u_1" }, specs);
const definitions = buildToolDefinitions({ enabled: ["calculator"] });
```

::note
**Shared error format.** Built-in tools return failures to the model as `{ "error": { "code": "...", "message": "..." } }` via [`toolError()`](/tools/custom-tools). Per-tool caps return `TOOL_LIMIT_REACHED` (see [Custom Tools](/tools/custom-tools#handle-tool-errors-and-troubleshoot-issues)), and exhausted turn budgets return `CALL_LIMIT_EXCEEDED` (see [Tool Loop](/tools/tool-loop#injected-prompts-and-error-messages)). Check each tool's page for its specific error codes.
::

## Explore built-in tools

::card-group
:::card{icon="i-lucide-calculator" title="Calculator" to="/tools/built-in-tools/calculator"}
Evaluate arithmetic and scientific expressions accurately via `mathjs`.
:::

:::card{icon="i-lucide-clock" title="Current Date and Time" to="/tools/built-in-tools/get-current-datetime"}
Return the server UTC timestamp and formatted local time for an IANA timezone.
:::

:::card{icon="i-lucide-arrow-left-right" title="Currency Converter" to="/tools/built-in-tools/currencies-convertor"}
Convert amounts between three-letter ISO currency codes with 6-hour caching.
:::

:::card{icon="i-lucide-search" title="Search Database" to="/tools/built-in-tools/search-db"}
Run semantic vector search across indexed document chunks with optional source filtering.
:::

:::card{icon="i-lucide-list" title="List Documents" to="/tools/built-in-tools/list-documents"}
Browse paginated metadata and short previews for stored documents, newest first.
:::

:::card{icon="i-lucide-file-text" title="Get Document" to="/tools/built-in-tools/get-document"}
Read a full document or walk long documents in paged chunk windows.
:::

:::card{icon="i-lucide-globe" title="Extractor" to="/tools/built-in-tools/extractor"}
Fetch and sanitize Markdown from web pages, text endpoints, and media URLs, plus standalone extraction and summarization helpers.
:::

:::card{icon="i-lucide-file-down" title="PDF Creator" to="/tools/built-in-tools/pdf-creator"}
Create or modify styled PDFs and return a cached download link.
:::

:::card{icon="i-lucide-file-spreadsheet" title="Styled Spreadsheet Creator" to="/tools/built-in-tools/create-styled-spreadsheet"}
Generate styled XLSX or CSV files from JSON rows and return a cached download link.
:::
::
