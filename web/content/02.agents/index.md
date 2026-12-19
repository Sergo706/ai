---
title: Agents
description: Build reusable, strongly typed AI agents with createAgent() backed by tools, MCP, conversations, and optional durable runs.
navigation:
  icon: i-lucide-bot
seo:
  title: Agents & createAgent() Runtime — Riavzon AI
  description: Create reusable AI agents with createAgent(), configure ModelOptions, stream turns with agent.chat(), buffer turns with agent.complete(), and close MCP cleanly.
---

[`createAgent()`](/api-reference#createagent) is the primary high-level abstraction in `@riavzon/ai`. Define an agent once at startup with an [`AgentConfig`](/api-reference#agentconfig) — covering its model, tools, memory, and optional run-system settings — and reuse it across requests.

Static setup happens inside `createAgent()`: built-in tool specs resolve, MCP servers connect, duplicate tool names fail fast, and inconsistent configuration (such as enabling `runs` or `compaction` without `conversation: { persist: true }`) throws immediately at construction rather than on the first user request.

## Create an agent

Pass an `AgentConfig<TMeta>` object to `createAgent<TMeta>()`. The optional `TMeta` generic types request-scoped metadata passed into your custom tool factories.

```ts [src/agents/support.ts]
import { createAgent } from "@riavzon/ai";

interface SupportMeta {
  tenantId: string;
  plan: "free" | "pro" | "enterprise";
}

export async function createSupportAgent() {
  return await createAgent<SupportMeta>({
    model: {
      model: "gpt-4o-mini",
      temperature: 0.3,
      maxTokens: 4096,
      thinkingEffort: "medium",
      tools: {
        temperature: 0.1,
        maxTokens: 2048,
        maxRounds: 6,
        maxCalls: 15,
      },
      body: {
        parallel_tool_calls: true,
      },
      request: {
        timeout: 60_000,
        maxRetries: 2,
      },
    },
    systemInstructions:
      "You are a technical support assistant. Cite facts from tools and keep replies clear.",
    tools: {
      common: ["calculator", "get_current_datetime", "search_db"],
    },
    conversation: {
      persist: true,
    },
    meta: {
      tenantId: "default",
      plan: "free",
    },
  });
}
```

## `AgentConfig` reference

Configure only the subsystems your agent needs. Omitting `conversation` creates a stateless agent that accepts caller-supplied `history` on each turn.

::field-group
  :::field{name="systemInstructions" type="string" required}
  System prompt prepended to every turn ahead of conversation history.
  :::

  :::field{name="meta" type="TMeta"}
  Default host-defined metadata merged with per-turn `input.meta` before calling each tool's `make(ctx)` factory.
  :::

  :::field{name="trace" type="readonly TraceExtension<Record<string, unknown>>[]"}
  Custom [`TraceExtension`](/api-reference#traceextension) hooks that observe every [`AgentEvent`](/api-reference#agentevent) and merge extra fields into the `trace` field on [`ChatTurnResult`](/api-reference#chatturnresult). Keep extensions passed to a shared `createAgent()` stateless, because the runtime reuses the same instances across concurrent turns (see [Trace Collection & Abort Control](/sse/trace-and-abort)).
  :::
::

### `model` (`ModelOptions`, required)

Provider model, sampling, reasoning effort, and request options (see [`ModelOptions`](/api-reference#modeloptions)).

::collapsible{name="ModelOptions properties"}
  :::field-group
    ::::field{name="model" type="string" required}
    Provider model ID, for example `"gpt-4o-mini"`.
    ::::

    ::::field{name="temperature" type="number"}
    Sampling temperature for the final answer call. Default: `0.4`.
    ::::

    ::::field{name="maxTokens" type="number"}
    Token cap for the final answer call, sent as `max_tokens`. Default: `8192`.
    ::::

    ::::field{name="thinkingEffort" type="'low' | 'medium' | 'high' | 'max'"}
    Reasoning budget, forwarded directly as OpenAI `reasoning_effort`.
    ::::

    ::::field{name="request" type="ModelRequestOptions"}
    Agent-wide OpenAI SDK transport options (such as `timeout`, `maxRetries`, and `headers`) bound once at construction. Cannot be overridden per turn via `input.model`.
    ::::
  :::
::

#### `model.tools`

Separate sampling and execution budgets during tool-decision rounds, independent from the final answer call.

::collapsible{name="model.tools properties"}
  :::field-group
    ::::field{name="temperature" type="number"}
    Sampling temperature for tool-decision rounds. Default: `0.1`.
    ::::

    ::::field{name="maxTokens" type="number"}
    Token cap for tool-decision rounds. Default: `4096`.
    ::::

    ::::field{name="maxRounds" type="number"}
    Maximum tool-enabled rounds per turn. Set to `0` to disable tools completely. Default: `5`.
    ::::

    ::::field{name="maxCalls" type="number"}
    Maximum attempted tool calls across all rounds (not per round). Default: `20`.
    ::::
  :::
::

#### `model.body` (`ModelBodyOptions`)

Optional OpenAI chat completion body fields ([`ModelBodyOptions`](/api-reference#modelbodyoptions)) spread into every request made by the agent. Keys not listed below are forwarded untouched, so provider-specific fields such as `thinking` work without a type change.

::collapsible{name="ModelBodyOptions properties"}
  :::field-group
    ::::field{name="top_p" type="number | null"}
    Nucleus sampling cutoff.
    ::::

    ::::field{name="presence_penalty" type="number | null"}
    Penalty for tokens that already appear in the text so far.
    ::::

    ::::field{name="frequency_penalty" type="number | null"}
    Penalty proportional to each token's frequency in the text so far.
    ::::

    ::::field{name="stop" type="string | string[] | null"}
    Stop sequences where the provider halts generation.
    ::::

    ::::field{name="seed" type="number | null"}
    Deterministic sampling seed when supported by the provider.
    ::::

    ::::field{name="response_format" type="ChatCompletionCreateParamsBase['response_format']"}
    Response format override. Overwritten with `{ type: "json_object" }` on turns that pass `input.json`.
    ::::

    ::::field{name="parallel_tool_calls" type="boolean"}
    Controls whether the provider may emit multiple tool calls in a single round.
    ::::

    ::::field{name="verbosity" type="ChatCompletionCreateParamsBase['verbosity']"}
    Provider verbosity hint when supported.
    ::::

    ::::field{name="service_tier" type="ChatCompletionCreateParamsBase['service_tier']"}
    Provider service tier preference.
    ::::
  :::
::

### `tools` (`ToolOptions<TMeta>`)

Built-in tools, custom per-request [`ToolSpec`](/api-reference#toolspec) definitions, and Streamable HTTP or local stdio MCP server connections exposed to the model ([`ToolOptions`](/api-reference#tooloptions)).

::collapsible{name="ToolOptions properties"}
  :::field-group
    ::::field{name="common" type="CommonTools<TMeta>"}
    Built-in tool names (such as `"calculator"` or `"get_current_datetime"`) or [`CommonToolEntry`](/api-reference#commontoolentry) override objects.
    ::::

    ::::field{name="specs" type="readonly ToolSpec<TMeta>[]"}
    Custom per-request tool definitions with their own JSON Schema, factory, and execution policies.
    ::::

    ::::field{name="mcp" type="readonly McpServerConfig[]"}
    Streamable HTTP or local stdio [`McpServerConfig`](/api-reference#mcpserverconfig) server configurations whose tools are exposed under each server's namespace.
    ::::

    ::::field{name="onConfirm" type="ToolConfirmationFn<TMeta>"}
    Shared [`ToolConfirmationFn`](/api-reference#toolconfirmationfn) callback `(toolName, args, ctx, execCtx) => boolean | Promise<boolean>` for tools that enable `requireConfirmation` without their own per-tool `spec.onConfirm`. You can override it per turn via `onConfirm` on [`ChatInput`](/api-reference#chatinput). See [Confirmation Policy](/tools/confirmation-policy).
    ::::
  :::
::

### `conversation` (`ConversationOptions`)

Enables persisted threads in the `conversations` and `messages` tables ([`ConversationOptions`](/api-reference#conversationoptions)). Omit to keep the agent stateless.

::collapsible{name="ConversationOptions properties"}
  :::field-group
    ::::field{name="persist" type="boolean"}
    Persist user and assistant messages automatically. Default: `true` when `conversation` is provided; omit `conversation` to keep the agent stateless.
    ::::
  :::
::

### `runs` (`RunOptions`)

Routes every turn through the durable run system (`runs` table, lease heartbeats, and an event log backed by Redis Streams or in-memory storage). Requires `conversation: { persist: true }`.

::collapsible{name="RunOptions properties"}
  :::field-group
    ::::field{name="kind" type="RunKind"}
    [`RunKind`](/api-reference#runkind) written to `runs.kind` for each turn. Default: `"chat"`.
    ::::

    ::::field{name="name" type="string"}
    Optional agent name stored in `runs.input.name` to distinguish multiple agents sharing one `kind`.
    ::::

    ::::field{name="registry" type="boolean"}
    Declared option in [`RunOptions`](/api-reference#runoptions) for in-process replay. Currently, `createAgent()` always registers the run in the in-process registry whenever `runs` is configured.
    ::::
  :::
::

### `compaction` (`CompactionOptions`)

Summarizes older messages into a rolling `compacted_summary` once estimated history tokens exceed `tokenThreshold` ([`CompactionOptions`](/api-reference#compactionoptions)). Requires `conversation`.

::collapsible{name="CompactionOptions properties"}
  :::field-group
    ::::field{name="temperature" type="number" required}
    Sampling temperature for the summarization call.
    ::::

    ::::field{name="maxTokens" type="number" required}
    Token cap for the summarization call.
    ::::

    ::::field{name="tokenThreshold" type="number" required}
    Estimated token ceiling (summary plus messages above the watermark) above which older messages are summarized.
    ::::

    ::::field{name="keepRecentMessages" type="number" required}
    Number of recent user and assistant messages kept verbatim after the summary.
    ::::

    ::::field{name="reserveTokens" type="number"}
    Extra token headroom reserved for the prompt (system instructions and user message), tool results, and final answer.
    ::::

    ::::field{name="attempts" type="number"}
    Write attempts when persisting the updated summary watermark; a failed write never fails the turn. Default: `2`.
    ::::
  :::
::

### `semanticCache` (`SemanticCacheOptions`)

Checks recent stored exchanges by cosine similarity and reuses a near-identical reply before calling the model ([`SemanticCacheOptions`](/api-reference#semanticcacheoptions)). Lookup is skipped when conversation persistence is off or the turn includes file attachments.

::collapsible{name="SemanticCacheOptions properties"}
  :::field-group
    ::::field{name="similarity" type="number"}
    Minimum cosine similarity required for a cached reply hit. Default: `0.9`.
    ::::

    ::::field{name="windowHours" type="number"}
    Lookback window in hours when searching earlier exchanges. Default: `24`.
    ::::

    ::::field{name="poisonTools" type="readonly string[]"}
    Tool names whose earlier use disqualifies a stored reply from being reused.
    ::::

    ::::field{name="skipEvaluator" type="(conversationId: number, message: string) => boolean"}
    Optional predicate; return `true` to bypass semantic cache lookup and call the model for the turn.
    ::::
  :::
::

### `attachments` (`AttachmentOptions`)

Per-parser configuration ([`AttachmentOptions`](/api-reference#attachmentoptions)) for files passed in `input.files`. Documents and text files become `<file>` text parts, images become real `image_url` parts, and audio becomes a `<video_transcript>` text part. Global limits apply to every parser unless that parser overrides them, and each parser is a discriminated union on `enabled`. See [File Attachments](/agents/attachments).

::collapsible{name="AttachmentOptions properties"}
  :::field-group
    ::::field{name="documents" type="DocumentAttachmentOptions"}
    [`DocumentAttachmentOptions`](/api-reference#documentattachmentoptions) config. Pass `{ enabled: false }` ([`DisabledAttachmentOptions`](/api-reference#disabledattachmentoptions)) to skip document inputs with a warning. See [`EnabledDocumentAttachmentOptions`](/api-reference#enableddocumentattachmentoptions) for enabled fields.
    ::::

    ::::field{name="images" type="ImageAttachmentOptions"}
    [`ImageAttachmentOptions`](/api-reference#imageattachmentoptions) config. Pass `{ enabled: false }` to skip image inputs with a warning. See [`EnabledImageAttachmentOptions`](/api-reference#enabledimageattachmentoptions) for enabled fields.
    ::::

    ::::field{name="audio" type="AudioAttachmentOptions"}
    [`AudioAttachmentOptions`](/api-reference#audioattachmentoptions) config. Pass `{ enabled: false }` to skip audio inputs with a warning. See [`EnabledAudioAttachmentOptions`](/api-reference#enabledaudioattachmentoptions) for enabled fields. Audio is skipped when whisper.cpp is not configured; the turn never throws for it.
    ::::

    ::::field{name="maxFiles" type="number"}
    Maximum attachments per turn across every kind. Default: `3`.
    ::::

    ::::field{name="maxBytes" type="number"}
    Maximum size of a single file in bytes. Default: `10485760` (10 MB).
    ::::

    ::::field{name="mimeTypes" type="readonly string[]"}
    Document MIME types accepted unless `documents.mimeTypes` overrides them. Any `text/*` type is always accepted. Default: `application/pdf`, `text/csv`, and `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`.
    ::::

    ::::field{name="maxPdfPages" type="number"}
    PDF pages extracted before truncation unless `documents.maxPdfPages` overrides it. Default: `5`.
    ::::

    ::::field{name="imageDetail" type="'auto' | 'low' | 'high'"}
    OpenAI [`ImageDetail`](/api-reference#imagedetail) hint applied to every image part. Default: `"auto"`.
    ::::

    ::::field{name="concurrency" type="number"}
    Batch width for images and audio. Each parser can override it.
    ::::
  :::
::

### `embedding` (`EmbeddingOptions`)

Reserved per-agent [`EmbeddingOptions`](/api-reference#embeddingoptions) override shape preserved on `agent.config`. Currently, agent turns use the global `embeddingConfig` supplied to [`configuration()`](/configuration).

::collapsible{name="EmbeddingOptions properties"}
  :::field-group
    ::::field{name="retrievalModel" type="string"}
    Embedding model ID for document chunks and RAG search queries.
    ::::

    ::::field{name="matchingModel" type="string"}
    Embedding model ID for semantic caching, user messages, and chunk deduplication.
    ::::

    ::::field{name="dimensions" type="number"}
    Vector dimension count.
    ::::
  :::
::

## Run turns: `chat()` vs. `complete()`

Every [`Agent<TMeta>`](/api-reference#agent) exposes two execution methods, plus `mcp`, `close()`, and `readonly config`.

::tabs
  :::tabs-item{icon="i-lucide-radio" label="agent.chat() (Streaming)"}
  `agent.chat(input)` returns `{ frames, done }`:
  
  - **`frames`**: an `AsyncIterable` of [`SseFrame`](/api-reference#sseframe) events emitted as the turn runs.
  - **`done`**: a `Promise<ChatTurnResult>` that resolves when the turn finishes, aborts, or fails.
  
  ```ts [src/stream-turn.ts]
  const stream = await agent.chat({
    message: "Summarize our latest Q4 billing report.",
    userId: "user_123",
    conversationId: 7,
    meta: { tenantId: "acme", plan: "enterprise" },
    user: {
      locale: "en-US",
      timezone: "America/New_York",
      currentDate: "2026-03-15",
    },
  });
  
  for await (const event of stream.frames) {
    if (event.type === "chunk") {
      process.stdout.write(String(event.text));
    }
  }
  
  const result = await stream.done;
  console.log("\nTools used:", result.toolsUsed);
  ```
  
    ::::warning
    When `runs` is **not** configured, the tool loop starts lazily when the first frame is pulled from `stream.frames`. If you never iterate `stream.frames`, `stream.done` will never resolve. Use `agent.complete()` whenever you only need the final result.
    ::::
  :::

  :::tabs-item{icon="i-lucide-check-circle" label="agent.complete() (Buffered)"}
  `agent.complete(input)` drains the turn internally and resolves directly with [`ChatTurnResult`](/api-reference#chatturnresult):
  
  ```ts [src/buffered-turn.ts]
  const result = await agent.complete({
    message: "What is 15% of 2,400?",
    userId: "user_123",
    model: {
      temperature: 0,
    },
  });
  
  console.log(result.text);
  console.log(result.conversationId);
  console.log(result.cached);
  console.log(result.trace);
  ```
  :::
::

### Per-turn overrides (`ChatInput`)

Every call to `agent.chat()` or `agent.complete()` accepts these request-scoped fields:

::collapsible{name="ChatInput properties"}
  :::field-group
    ::::field{name="message" type="string" required}
    The user prompt for this turn.
    ::::

    ::::field{name="userId" type="string"}
    Owning user ID. Required whenever `conversation` is configured so database rows stay scoped to the owning user.
    ::::

    ::::field{name="conversationId" type="number"}
    Resumes an existing thread. Omit to create a new conversation titled from `message`.
    ::::

    ::::field{name="history" type="readonly HistoryMessage[]"}
    Manual [`HistoryMessage[]`](/api-reference#historymessage) list used only for stateless agents (ignored when `conversation` is configured).
    ::::

    ::::field{name="files" type="readonly AttachmentInput[]"}
    [`AttachmentInput`](/api-reference#attachmentinput) attachments for this turn. A plain `File` is classified by MIME type; use `{ type: "image" | "audio" | "document", source }` for URLs and raw bytes. Parsed documents and transcripts become text parts and images become `image_url` parts. See [File Attachments](/agents/attachments).
    ::::

    ::::field{name="runId" type="string"}
    Explicit run identifier when `runs` is enabled. Generated via `crypto.randomUUID()` when omitted.
    ::::

    ::::field{name="signal" type="AbortSignal"}
    Cancellation signal merged with the run's internal stop signal.
    ::::

    ::::field{name="model" type="Partial<Omit<ModelOptions, 'request'>>"}
    Per-turn [`ModelOptions`](/api-reference#modeloptions) overrides (`request` remains agent-wide).
    ::::

    ::::field{name="meta" type="Partial<TMeta>"}
    Partial metadata shallow-merged over `AgentConfig.meta` for this turn's tool factories.
    ::::

    ::::field{name="onConfirm" type="ToolConfirmationFn<TMeta>"}
    Per-turn confirmation callback `(toolName, args, ctx, execCtx) => boolean | Promise<boolean>` that overrides `AgentConfig.tools.onConfirm` for tools using `requireConfirmation` without their own `spec.onConfirm`. See [Confirmation Policy](/tools/confirmation-policy).
    ::::
  :::
::

#### `ChatInput.user`

Optional context about the person asking, formatted and appended to `systemInstructions` when any field is populated.

::collapsible{name="ChatInput.user properties"}
  :::field-group
    ::::field{name="locale" type="string"}
    Locale hint, for example `"en-US"`.
    ::::

    ::::field{name="timezone" type="string"}
    Timezone hint, for example `"America/New_York"`.
    ::::

    ::::field{name="geo" type="string"}
    Location or region hint for locally relevant answers.
    ::::

    ::::field{name="currentDate" type="string"}
    Explicit current date and time string, rendered as `Current time`.
    ::::

    ::::field{name="other" type="readonly string[]"}
    Additional facts included as a JSON array when non-empty.
    ::::
  :::
::

::note
**Prompt additions from `ChatInput.user`.** Each turn builds the first `system` message fresh from `systemInstructions` (never saved to the `messages` table). When you populate any field on `input.user`, `createAgent()` appends this block to `systemInstructions`:

```text [Appended to systemInstructions when input.user is set]
Information about the user:
- Locale: <user.locale>
- Timezone: <user.timezone>
- Geo: <user.geo>
- Current time: <user.currentDate>
- Other: <JSON array of user.other>
```

Only populated fields are included; if `input.user` has no populated fields, nothing is appended. For other injected prompt formats, see:

- [File Attachments](/agents/attachments#understand-what-the-model-receives) for parsed files and transcripts
- [Conversations & Compaction](/agents/conversations-and-compaction#compaction-behavior) for rolling summaries
- [Low-Level Tool Loop](/tools/tool-loop#injected-prompts-and-error-messages) for tool-loop synthesis and errors
- [Structured Output](/agents/structured-output#exact-prompts-used-in-validated-json-mode) for validation repair retries
::

#### `ChatInput.json` (`JsonOptions<S>`)

Requests raw JSON mode (`response_format: { type: "json_object" }`) or Zod-validated structured output with automatic repair retries ([`JsonOptions`](/api-reference#jsonoptions)).

::collapsible{name="JsonOptions properties"}
  :::field-group
    ::::field{name="validate" type="boolean"}
    When `false` or omitted, streams raw JSON text in `ChatTurnResult.text` with no extra validation call. When `true`, validates against `schema`, runs repair retries on mismatch, and populates `ChatTurnResult.structured` (non-streaming). Default: `false`.
    ::::

    ::::field{name="schema" type="S extends z.ZodType"}
    Zod schema the answer must satisfy. Required when `validate: true`.
    ::::

    ::::field{name="schemaName" type="string"}
    Schema label rendered into repair prompts. Default: `"results"`.
    ::::

    ::::field{name="maxRetries" type="number"}
    Repair attempts after the initial reply fails validation. Default: `2`.
    ::::

    ::::field{name="includeSchemaInPrompt" type="boolean"}
    Whether to include the rendered schema in each repair prompt. Default: `true`.
    ::::
  :::
::

### Stream handle (`ChatStream<TStructured>`)

Live [`ChatStream`](/api-reference#chatstream) handle returned by `agent.chat()`.

::collapsible{name="ChatStream properties"}
  :::field-group
    ::::field{name="frames" type="AsyncIterable<SseFrame>"}
    Live stream of [`SseFrame`](/api-reference#sseframe) events for the turn, including any mid-call progress or custom events emitted by tools.
    ::::

    ::::field{name="done" type="Promise<ChatTurnResult<TStructured>>"}
    Resolves with the final `ChatTurnResult` when the turn finishes, aborts, or fails.
    ::::
  :::
::

### Turn output (`ChatTurnResult<TStructured>`)

Resolved by `stream.done` (from `agent.chat()`) and returned directly by `agent.complete()`.

::collapsible{name="ChatTurnResult properties"}
  :::field-group
    ::::field{name="runId" type="string"}
    Present when `runs` is enabled.
    ::::

    ::::field{name="conversationId" type="number"}
    Present when `conversation` persistence is enabled.
    ::::

    ::::field{name="text" type="string"}
    The assistant's final text. Empty when the turn failed before answering.
    ::::

    ::::field{name="toolsUsed" type="readonly string[]"}
    Tool names called by the model during the turn, in order.
    ::::

    ::::field{name="trace" type="(MessageTrace & Record<string, unknown>) | null"}
    Captured [`MessageTrace`](/api-reference#messagetrace) reasoning rounds, tool steps, and any fields contributed by configured `trace` extensions, or `null` if nothing was recorded.
    ::::

    ::::field{name="cached" type="boolean"}
    `true` when the answer was served from semantic cache instead of calling the model.
    ::::

    ::::field{name="structured" type="TStructured"}
    Validated object returned only when the turn passed `json: { validate: true, schema }`.
    ::::

    ::::field{name="error" type="Error"}
    Set when a streaming turn failed.
    ::::
  :::
::

### Transport-level request options (`model.request`)

Use `model.request` ([`ModelRequestOptions`](/api-reference#modelrequestoptions)) to attach OpenAI SDK transport options (such as timeouts, retries, and custom headers) to every completion call. `createAgent()` binds these options once at construction for all turns and compaction calls, so you cannot override them per turn via `input.model`:

```ts [src/agents/request-options.ts]
import { createAgent } from "@riavzon/ai";

export const gatewayAgent = await createAgent({
  model: {
    model: "gpt-4o-mini",
    request: {
      timeout: 45_000,
      maxRetries: 3,
      headers: {
        "X-App-Name": "support-portal",
        "X-Region": "eu-central-1",
      },
    },
  },
  systemInstructions: "You are a concise support assistant.",
});
```

### Streaming vs. validated JSON error handling

Error handling intentionally differs between streaming turns and validated JSON turns:

- **Streaming turns** (`agent.chat()` without `json.validate`, or `agent.complete()`): unexpected failures are caught inside the turn, emitted as a terminal `{ type: "error", message }` frame, recorded on the `runs` row when `runs` is enabled, and surfaced on `ChatTurnResult.error` so SSE responses terminate cleanly.
- **Validated JSON turns** (`json: { validate: true, schema }`): if parsing, schema validation, or the provider fails after all repair retries, the turn marks any active run `aborted` or `failed` and **rethrows** so callers never receive unvalidated data typed as `z.output<S>`.

## Release resources with `agent.close()`

When an agent configures `tools.mcp`, `createAgent()` opens live MCP client connections (and spawns child processes for local stdio servers). Always call `await agent.close()` during graceful shutdown to disconnect every MCP server and terminate stdio child processes cleanly. An agent cannot be used after `close()` completes.

```ts [src/shutdown.ts]
const agent = await createSupportAgent();

process.on("SIGTERM", async () => {
  await agent.close();
  process.exit(0);
});
```

## Inspect MCP servers with `agent.mcp`

When `tools.mcp` is configured, `agent.mcp` exposes the live [`McpToolset`](/api-reference#mcptoolset) attached to the agent (otherwise it is `undefined`). Use it outside a turn to inspect servers, read resources or prompts, and run health checks or refreshes. See [MCP Tools](/tools/mcp-tools) for usage details.

## Escape the abstraction (`agent.config`)

Every agent exposes `readonly config: AgentConfig<TMeta>` so you can inspect the resolved configuration or drop down to [`executeToolLoop()`](/tools/tool-loop), [`buildToolRegistry()`](/tools/tool-middlewares), and [`runAgentStream()`](/sse/chat-primitives) directly whenever a route needs custom orchestration.

## Explore agent capabilities

::card-group
  :::card{icon="i-lucide-messages-square" title="Conversations & Compaction" to="/agents/conversations-and-compaction"}
  Persist multi-turn threads, replay tool traces across turns, and keep long histories inside token budgets.
  :::

  :::card{icon="i-lucide-braces" title="Structured Output" to="/agents/structured-output"}
  Request raw JSON mode or Zod-validated objects with automatic repair retries.
  :::

  :::card{icon="i-lucide-paperclip" title="File Attachments" to="/agents/attachments"}
  Attach documents, images, and audio, configure each parser, and control what the model receives and stores.
  :::

  :::card{icon="i-lucide-gauge" title="Semantic Caching" to="/agents/semantic-caching"}
  Serve near-identical repeated questions from a vector-backed cache with tenant scoping and exclusions for live-data tools.
  :::

  :::card{icon="i-lucide-plug" title="MCP Tools" to="/tools/mcp-tools"}
  Connect Streamable HTTP or local stdio MCP servers with namespacing, caching, and live `agent.mcp` access.
  :::

  :::card{icon="i-lucide-shield-check" title="Durable Agent Runs" to="/agents/agent-runs"}
  Back every agent turn with a database lease, Redis event stream, and client reattach support.
  :::

  :::card{icon="i-lucide-layers" title="Production Agent & Streaming Recipes" to="/agents/production-agent-and-streaming"}
  Full-featured agent setup with complete CLI, HTTP server, and frontend SSE client examples.
  :::
::
