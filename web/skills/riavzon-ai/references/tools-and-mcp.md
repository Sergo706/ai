# Tools, Built-ins, Caching & MCP (`@riavzon/ai`)

## Built-in Common Tools (`tools.common`)

Enable built-in tools by name or override config in `createAgent({ tools: { common: [...] } })`, or resolve them standalone with `resolveCommonTools(entries)`.

| Tool Name                   | Peer Dependency                          | Cache Backing                 | Notes                                                                                                                                                                                                                                                                                                                                              |
| --------------------------- | ---------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `calculator`                | `mathjs`                                 | None                          | Evaluates mathematical expressions safely                                                                                                                                                                                                                                                                                                          |
| `currencies_convertor`      | `easy-currencies`                        | `redis` (memory or Redis)     | Live FX conversion                                                                                                                                                                                                                                                                                                                                 |
| `get_current_datetime`      | None                                     | None                          | Returns current timestamp / timezone info                                                                                                                                                                                                                                                                                                          |
| `extractor`                 | `@steipete/summarize-core`               | Memory (`MiniCache`) or Redis | Extracts HTML, raw text/Markdown/JSON, and media transcripts (rejects binaries, honors `AbortSignal`, and recovers article prose if an embedded `<track>` hijacks an HTML page without a second origin request); dual namespaces `ext:lim:` / `ext:full:`, sanitizes Markdown before model handoff; limits configurable via `EXTRACTOR_*` env vars |
| `search_db`                 | DB vector peer                           | None                          | Tenant-scoped vector search over `document_chunks`                                                                                                                                                                                                                                                                                                 |
| `list_documents`            | DB peer                                  | None                          | Lists paginated metadata (`id`, `title`, `createdAt`, `chunkCount`, `preview`) for a user's stored documents (`listToolDocuments`)                                                                                                                                                                                                                 |
| `get_document`              | DB peer                                  | `redis` (scoped)              | Reads stored document text with `DOCUMENT_*` read budgets (`readToolDocument`)                                                                                                                                                                                                                                                                     |
| `pdf_creator`               | `pdf-lib`, `@pdf-lib/fontkit`, `ioredis` | Redis required                | Generates PDFs and stores download bytes under `fileKey` (`AGENT_GENERATED_FILE_TTL`)                                                                                                                                                                                                                                                              |
| `create_styled_spreadsheet` | `exceljs`, `ioredis`                     | Redis required                | Generates styled `.xlsx` workbooks and stores download bytes under `fileKey`                                                                                                                                                                                                                                                                       |

### Overriding Built-in Tools

Pass a `CommonToolEntry<TMeta>` object (`{ name, cache?, maxCalls?, concurrency?, stream?, make? }`) inside `tools.common` to tune defaults or swap the handler:

```ts
tools: {
  common: [
    "calculator",
    { name: "get_document", maxCalls: 2, cache: { ttl: 1800, scoped: true } },
    { name: "extractor", concurrency: 2 },
  ],
}
```

## Authoring Custom `ToolSpec`s

A `ToolSpec<TMeta>` binds an OpenAI `ChatCompletionTool` definition (`definitions`) to a per-turn factory `make(ctx: ToolFactoryContext<TMeta>)` plus declarative caching, concurrency, call caps, and stream policy:

```ts
import { z } from "zod";
import {
  toolError,
  jsonToMarkdown,
  type ToolSpec,
  type ToolHandler,
} from "@riavzon/ai";

// Reusable parameterized factory for standalone or agent handlers
export function createInventoryHandler(deps: {
  tenantId: string;
}): ToolHandler {
  return async (rawArgs, ctx) => {
    const parsed = z.object({ sku: z.string().min(1) }).safeParse(rawArgs);
    if (!parsed.success) {
      return toolError("INVALID_ARGS", parsed.error.message);
    }

    ctx.emit?.({
      type: "agent_progress",
      agent: "inventory",
      state: "running",
    });
    const stock = await fetchStock(deps.tenantId, parsed.data.sku);
    return { sku: parsed.data.sku, stock };
  };
}

export const inventoryTool: ToolSpec<{ tenantId: string }> = {
  name: "check_inventory",
  definitions: {
    type: "function",
    function: {
      name: "check_inventory",
      description: "Return live stock counts for a product SKU.",
      parameters: {
        type: "object",
        properties: { sku: { type: "string" } },
        required: ["sku"],
      },
    },
  },
  maxCalls: 8,
  concurrency: 3,
  cache: {
    ttl: 120,
    scoped: true,
    normalizeArgs: (a) => ({
      sku: String(a.sku ?? "")
        .trim()
        .toUpperCase(),
    }),
  },
  stream: {
    emitArgs: true,
    emitResult: "preview", // "full" | "preview" | "none"
    serializeForModel: (result) => jsonToMarkdown(result),
  },
  make: ({ meta }) =>
    createInventoryHandler({ tenantId: meta?.tenantId ?? "default" }),
};
```

### Error & Policy Helpers

- **`toolError(code, message, details?)`:** Returns a structured JSON string error envelope so the model can recover instead of crashing the turn.
- **`confirmTool(name, handler, confirm)`:** Low-level wrapper gating any `ToolHandler` behind `(rawArgs, execCtx) => boolean | Promise<boolean>`, returning `USER_DENIED` on rejection and checking `execCtx.signal` before/after awaiting `confirm`.
- **`withToolCache(name, handler, ttlSeconds, scope, normalizeArgs?)`:** Wraps standalone `ToolHandler`s with deterministic cache keys.
- **`limitTool(name, maxCalls, handler, counts)` / `trackTool(name, handler, usedTools)`:** Apply call budgets and usage tracking outside `buildToolRegistry()`.
- **`ToolStreamPolicy`:** Controls `emitArgs` (whether `tool_start` includes args), `emitResult` (`"full" | "preview" | "none"` on `tool_end`), `maxCalls` (surfaced as `callTotal`), and `serializeForModel` (converts non-string results before sending to the LLM — `jsonToMarkdown` saves tokens over raw JSON).

### Tool Confirmation Middleware (`spec.onConfirm` & `requireConfirmation`)

Gate risky custom, built-in (`CommonToolEntry`), or MCP (`McpToolPolicy`) tools before execution:

- **Per-tool hook (`spec.onConfirm`):** `ToolSpecConfirmFn<TMeta>` (`(args, ctx, execCtx) => boolean | Promise<boolean>`) runs only for that tool, activates confirmation automatically (unless `requireConfirmation: false`), and takes precedence over shared callbacks. Combine with a `ToolConfirmationPredicate<TMeta>` to prompt only on matching calls.
- **Shared fallback (`tools.onConfirm` / `ChatInput.onConfirm` / `buildToolRegistry(ctx, specs, { onConfirm })`):** `ToolConfirmationFn<TMeta>` (`(toolName, args, ctx, execCtx) => boolean | Promise<boolean>`) handles tools declaring `requireConfirmation: true` (or a predicate returning `true`) without their own `spec.onConfirm`. Per-turn `ChatInput.onConfirm` overrides `AgentConfig.tools.onConfirm`.
- **Fail closed & middleware order:** Missing any `onConfirm` when confirmation triggers returns `CONFIRMATION_REQUIRED` without calling the handler; returning `false` returns `USER_DENIED`. Wrapper order is `trackTool` → confirmation gate → `withToolCache` → `limitTool` → handler (denied calls never burn `maxCalls` or leak cached values; exhausted uncached caps short-circuit to `TOOL_LIMIT_REACHED` without prompting). Use `concurrency: 1` on tools prompting an interactive CLI (`readline`) so parallel tool calls prompt sequentially.
- **Custom `ToolSpec` middleware pattern:** Wrap `spec.make(ctx)` into a new `ToolSpec<TMeta>` and delegate approval logic to `confirmTool(spec.name, spec.make(ctx), ...)` + `ToolSpecConfirmFn<TMeta>` + `getConfiguration().logger` for custom cross-cutting policies (such as audit logging or bespoke approval wrappers).

## MCP Servers (`tools.mcp`, `agent.mcp` & `createMcpToolset`)

Requires `@modelcontextprotocol/client` (v2+; `@modelcontextprotocol/client/stdio` loads lazily only when a stdio server is configured). Connects to **Streamable HTTP** (`url`, `auth?`) or local **stdio** (`command`, `args?`, `env?`, `cwd?`, `stderr?`, `maxBufferSize?`) MCP servers — you can mix both in one array. Shared `McpServerBaseConfig` options include `namespace`, `exclude`, `clientInfo`, `policy`, `contentParsers`, `versionNegotiation` (defaults to `{ mode: "auto" }` on HTTP and `{ mode: "legacy" }` on stdio to avoid an extra sibling probe spawn unless opted in for 2026-07-28 stdio features), `requestTimeoutMs` (forwarded to `connect`, `tools/list`, `tools/call`, `resources/*`, and `prompts/*`; falls back to SDK default `60_000` ms), `resetTimeoutOnProgress` + `maxTotalTimeoutMs` + `onProgress` (attaches `_meta.progressToken` on `tools/call`, `resources/read`, and `prompts/get`, streaming `notifications/progress` and resetting the timeout while progress arrives; callback errors warn and never fail the call), and `onElicit` (bare handler function advertising `form` mode, or `{ handler, modes: ["form", "url"] }`, wired to `elicitation/create` and 2026-07-28 `input_required`), and `cache` (opt-in SEP-2549 response caching and `prior` discovery caching: `{ useStorage?, partition?, defaultTtlMs?, priorDiscovery? }` — set `partition` whenever multiple users with separate credentials share one Redis instance; `priorDiscovery` skips `server/discover` on reconnect with bounded TTLs and retries once without `prior` if a cached `"modern"` verdict fails on connect or on the first catalog read). Stdio `stderr` defaults to `"pipe"` (line-buffered UTF-8 forwarded to `logger.debug` with `{ namespace, command, stderr }`; transport errors and unexpected child exits log at `logger.warn`), and `env` merges over `getDefaultEnvironment()` without leaking ambient secrets.

Each MCP tool becomes an OpenAI function definition + live `ToolSpec`, supports namespacing and exclusion lists, prefers `structuredContent`, and parses `content` blocks: text and text resources pass through; `image` blocks and `image/*` blobs become `<image mimeType="..." bytes="..." />` markers; `audio` becomes `<video_transcript>` text (skipped with a warning when whisper.cpp is unconfigured); other `resource.blob` payloads go through `parseDocuments()` as `<file>` text. Configure per server with `contentParsers: { enabled?, images?, audio?, documents? }`. Parse failures warn and skip the block; they never fail the tool call.

Servers that advertise MCP `resources` or `prompts` capabilities populate `mcp.resources`, `mcp.resourceTemplates` (skipping cleanly on `-32601`), and `mcp.prompts` (tool-only servers receive zero extra RPCs). Non-empty instructions from `server/discover` or `initialize` populate `mcp.instructions` (`{ namespace?, instructions }[]`) and are **never** auto-injected into `systemInstructions` (opt in per trusted namespace). `mcp.servers` (`McpServerInfo[]`) exposes the negotiated `era`, `protocolVersion`, `serverInfo`, and `discover` payload per connection. Call `mcp.readResource(uri, { namespace?, signal?, cacheMode? })` for raw `contents` + `contentParsers`-parsed `text`, `mcp.getPrompt(name, args?, { namespace?, signal? })` for raw `messages` + OpenAI-ready `chatMessages` (user `image` blocks map to `image_url` data URIs), and `mcp.checkHealth({ namespace?, signal? })` for era-aware liveness probes (`server/discover` on `2026-07-28+` connections, `ping` on `2025-*` connections; individual failures resolve with `ok: false`). `mcp.refresh()` passes `cacheMode: "refresh"` on all four list calls to bypass fresh `ttlMs` entries and updates `definitions`, `specs`, `resources`, `resourceTemplates`, and `prompts` in place (keeping `instructions` and `servers` until `close()`), and `createAgent()` exposes the live `McpToolset` as `agent.mcp` whenever `tools.mcp` is configured.

```ts
import { createAgent, createMcpToolset } from "@riavzon/ai";

// Option A: Managed inside createAgent() (mix HTTP and local stdio servers)
const agent = await createAgent({
  model: { model: "gpt-4.1-mini" },
  systemInstructions: "Use MCP tools when helpful.",
  tools: {
    mcp: [
      {
        namespace: "docs",
        url: "https://ai.riavzon.com/mcp",
        auth: { type: "bearer", token: () => process.env.MCP_TOKEN ?? "" },
        exclude: ["admin_tool"],
        requestTimeoutMs: 15_000,
        policy: { maxCalls: 6, concurrency: 2, cache: { ttl: 300 } },
        contentParsers: {
          documents: { enabled: true, maxPdfPages: 10 },
          images: { enabled: true },
          audio: { enabled: false },
        },
      },
      {
        namespace: "fs",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
        cwd: "/workspace",
        stderr: "pipe", // default; routes lines to logger.debug
        policy: { requireConfirmation: true, concurrency: 1 },
        onElicit: async (params, ctx) => {
          console.log(`[${ctx.namespace}] ${params.message}`);
          return { action: "accept", content: { confirmed: true } };
        },
      },
    ],
  },
});

// Read resources or render prompts from the live MCP connections:
const doc = await agent.mcp?.readResource("file:///workspace/README.md");
const prompt = await agent.mcp?.getPrompt("review", { file: "agent.ts" });

// On shutdown (closes HTTP sessions and terminates stdio child processes):
await agent.close();

// Option B: Standalone toolset (takes an array of McpServerConfig)
const mcp = await createMcpToolset([
  { namespace: "docs", url: "https://ai.riavzon.com/mcp" },
  {
    namespace: "git",
    command: "uvx",
    args: ["mcp-server-git", "--repository", "."],
    // Opt into 2026-07-28 stdio negotiation only when needed:
    // versionNegotiation: { mode: "auto" },
  },
]);
try {
  // Pass mcp.specs into buildToolRegistry(ctx, [...])
  // Or read mcp.resources / mcp.prompts via mcp.readResource() / mcp.getPrompt()
} finally {
  await mcp.close();
}
```

## Standalone URL Extraction & Summarization

Requires optional peer `@steipete/summarize-core`. Unlike the built-in `extractor()` tool handler (which sanitizes Markdown, caches per URL, and never invokes an LLM), these standalone helpers expose raw extraction and opt-in LLM condensation directly:

- `extractWithSummarize(url, options?)` → `Promise<SummarizeExtraction>` (defaults from `configuration({ extractor })`; extracts HTML pages, non-HTML text/Markdown/JSON/YAML/XML endpoints up to `maxTextBytes` (default 10 MiB), and direct audio/video/Loom URLs by auto-selecting `mediaTranscript: "prefer"` unless overridden; recovers HTML article prose in memory without a second origin request when an embedded `<track>` hijacks an HTML article in `"auto"` mode; honors `options.signal` and rejects with `RequestAbortedError` on abort, exported `NotExtractableError` on binary payloads, attachment downloads, or spoofed binaries, `ContentTooShortError` below `minCharacters`, or `ExtractionDeadlineError` on `deadlineMs` timeouts).
- `extractManyWithSummarize(urls, options?)` → `Promise<SummarizeOutcome[]>` (concurrent via `Promise.all`; isolates per-URL extraction errors into `{ url, ok: false, error }` while propagating `RequestAbortedError` when `options.signal` aborts).
- `summarizeWithLlm(extraction, log, options?)` → `Promise<LlmSummary>` (uses `openAiConfig`, `options.model ?? config.extractor.llmModel`, `options.minCharactersToSummarize ?? config.extractor.llmMinCharacters ?? 4_000`, `options.length ?? config.extractor.llmLength ?? "medium"`, and `config.extractor.llmTemperature ?? 0.2`; returns `passthrough: true` without calling the model when shorter than threshold or if the model replies empty; throws on blank content or missing model).
- `withLlmSummary(extraction, log, options?)` → `Promise<SummarizeExtraction & { summary: LlmSummary }>` (replaces `content`/`characters` in place while preserving metadata).
- Global `configuration({ extractor })` also supports `mediaTranscript`, `youtubeTranscript`, `transcriptTimestamps`, `maxTextBytes`, `remoteMediaMaxBytes` (podcast downloads via `SUMMARIZE_REMOTE_MEDIA_MAX_BYTES`), and `transcription` cloud provider keys (`openaiApiKey`, `groqApiKey`, `geminiApiKey`, `geminiModel`, `deepgramApiKey`, `assemblyaiApiKey`, `elevenlabsApiKey`, `falApiKey`).

## Standalone Tool Loop (`executeToolLoop`)

Use `executeToolLoop()` directly for zero-DB CLI tools or custom provider pipelines (`buildToolRegistry` takes `(ctx, specs)`). When `emit` is omitted in `stream: true` mode, the returned `AsyncGenerator` yields all tool-round and synthesis events; passing `emit` (as shown below or with `createEventSink().push`) routes tool-round events through `emit` without double-delivering them:

```ts
import {
  aiClients,
  buildToolRegistry,
  executeToolLoop,
  resolveCommonTools,
  type AgentEvent,
} from "@riavzon/ai";

const client = aiClients();
const registry = buildToolRegistry(
  { userId: "cli_user", meta: { tenantId: "acme" } },
  [...resolveCommonTools(["calculator"]), inventoryTool],
);

const onEvent = (event: AgentEvent) => {
  if (event.type === "chunk") process.stdout.write(event.text);
  if (event.type === "error")
    process.stderr.write(`\n[error] ${event.message}\n`);
};

for await (const event of executeToolLoop({
  client,
  model: "gpt-4.1-mini",
  messages: [
    { role: "system", content: "Be concise." },
    { role: "user", content: "What is 19% of 4820?" },
  ],
  availableTools: Object.values(registry.definitions),
  handlers: registry.handlers,
  toolStreaming: registry.toolStreaming,
  toolConcurrency: registry.toolConcurrency,
  chat: { temperature: 0.3, maxTokens: 2048 },
  tools: { temperature: 0.1, maxTokens: 2048, maxRounds: 5, maxCalls: 15 },
  thinkingEffort: "low",
  stream: true,
  emit: onEvent,
  signal: AbortSignal.timeout(30_000),
})) {
  onEvent(event);
}
```
