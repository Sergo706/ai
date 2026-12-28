---
title: Agents
description: Build reusable, strongly typed AI agents with createAgent() backed by tools, MCP, conversations, and optional durable runs.
navigation:
  icon: i-lucide-bot
seo:
  title: Agents & createAgent() Runtime — Riavzon AI
  description: Create reusable AI agents with createAgent(), configure ModelOptions, understand runtime limits and yielded error frames, and run turns with agent.chat() or agent.complete().
---

[`createAgent()`](/api-reference/agents#createagent) is the primary high-level abstraction in `@riavzon/ai`. Define an agent once at startup with an [`AgentConfig`](/api-reference/agents#agentconfig) — covering its model, tools, skills, memory, and optional run-system settings — and reuse it across requests.

Static setup happens inside `createAgent()`: built-in tool specs resolve, MCP servers connect, `SKILL.md` folders validate, duplicate tool or skill names fail fast, and inconsistent configuration (such as enabling `runs` or `compaction` without `conversation: { persist: true }`) throws immediately at construction rather than on the first user request.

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
  Custom [`TraceExtension`](/sse/trace-collection) hooks that observe every [`AgentEvent`](/api-reference/tools#agentevent) and merge extra fields into the `trace` field on [`ChatTurnResult`](/api-reference/agents#chatturnresult). Keep extensions passed to a shared `createAgent()` stateless, because the runtime reuses the same instances across concurrent turns.
  :::
::

### `model` (`ModelOptions`, required)

Provider model, sampling, reasoning effort, and request options on [`ModelOptions`](/api-reference/agents#modeloptions).

::collapsible{name="ModelOptions properties"}
  :::field-group
    ::::field{name="model" type="string" required}
    Provider model ID, for example `"gpt-4o-mini"`.
    ::::

    ::::field{name="temperature" type="number"}
    Sampling temperature for the final answer call. Default: `0.4`.
    ::::

    ::::field{name="maxTokens" type="number"}
    Token cap for the final answer call (and for streamed tool rounds), sent as `max_tokens`. Default: `8192`.
    ::::

    ::::field{name="thinkingEffort" type="'low' | 'medium' | 'high' | 'max'"}
    Reasoning budget ([`ThinkingEffort`](/api-reference/tools#thinkingeffort)), forwarded directly as OpenAI `reasoning_effort`.
    ::::

    ::::field{name="request" type="ModelRequestOptions"}
    Agent-wide OpenAI SDK transport options ([`ModelRequestOptions`](/api-reference/agents#modelrequestoptions), such as `timeout`, `maxRetries`, and `headers`) bound once at construction. Cannot be overridden per turn via `input.model`.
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
    Token cap for non-streaming tool-decision rounds. Default: `4096`.
    ::::

    ::::field{name="maxRounds" type="number"}
    Maximum tool-enabled rounds per turn. Set to `0` to disable tools completely. Default: `5`.
    ::::

    ::::field{name="maxCalls" type="number"}
    Maximum attempted tool calls across all rounds (not per round). Default: `20`.
    ::::

    ::::field{name="context" type="ToolLoopContextOptions"}
    Stateless mid-turn context budget ([`ToolLoopContextOptions`](/api-reference/tools#toolloopcontextoptions), configured as described in [Context Management](/agents/context-management)). When a tool round would exceed `contextWindow - reserveTokens`, the guard prunes older tool results, optionally folds them into an in-memory rolling summary, and trims as a last resort without touching stored history or traces. Omit to disable.
    ::::

    ::::field{name="media" type="ToolLoopMediaOptions"}
    Binary media handling for tool results ([`ToolLoopMediaOptions`](/api-reference/tools#toolloopmediaoptions), detailed in [Tool Media & Vision](/tools/tool-media)). The `audio` branch handles audio clips and MP4 video. Every branch (`images`, `documents`, and `audio`) defaults to off so text-only models never receive `image_url` payloads unless you opt in.
    ::::
  :::
::

#### `model.body` (`ModelBodyOptions`)

Optional OpenAI chat completion body fields ([`ModelBodyOptions`](/api-reference/tools#modelbodyoptions)) spread into tool-loop completion requests (not into compaction summarization or schema-repair retries). Keys not listed below are forwarded untouched, so provider-specific fields such as `thinking` work without a type change.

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

::note
When `model.tools.context` is enabled, the loop adds `stream_options: { include_usage: true }` to streamed tool rounds unless `model.body` already declares a `stream_options` key. Set `stream_options: undefined` in `model.body` to omit the field entirely on strict gateways. Read [Usage calibration and stream options](/agents/context-management#usage-calibration-and-stream-options).
::

### `tools` (`ToolOptions<TMeta>`)

Built-in tools, custom per-request [`ToolSpec`](/tools/custom-tools) definitions, and Streamable HTTP or local stdio MCP server connections exposed to the model ([`ToolOptions`](/api-reference/agents#tooloptions)).

::collapsible{name="ToolOptions properties"}
  :::field-group
    ::::field{name="common" type="CommonTools<TMeta>"}
    Built-in tool names (such as `"calculator"` or `"get_current_datetime"`) or [`CommonToolEntry`](/api-reference/tools#commontoolentry) override objects.
    ::::

    ::::field{name="specs" type="readonly ToolSpec<TMeta>[]"}
    Custom per-request tool definitions with their own JSON Schema, factory, and execution policies.
    ::::

    ::::field{name="mcp" type="readonly McpServerConfig[]"}
    Streamable HTTP or local stdio [`McpServerConfig`](/api-reference/mcp#mcpserverconfig) server configurations whose tools are exposed under each server's namespace.
    ::::

    ::::field{name="onConfirm" type="ToolConfirmationFn<TMeta>"}
    Shared [`ToolConfirmationFn`](/tools/confirmation-policy) callback `(toolName, args, ctx, execCtx) => boolean | Promise<boolean>` for tools that enable `requireConfirmation` without their own per-tool `spec.onConfirm`. You can override it per turn via `onConfirm` on [`ChatInput`](/api-reference/agents#chatinput).
    ::::
  :::
::

### `skills` (`SkillOptions<TMeta>`)

Reusable `agentskills.io` `SKILL.md` playbooks, sandboxed `references/` and `assets/` files, opt-in `scripts/` runners, and skill-unlocked `ToolSpec` tools configured via [`SkillOptions`](/skills).

::collapsible{name="SkillOptions properties"}
  :::field-group
    ::::field{name="specs" type="readonly SkillSpec<TMeta>[]"}
    Pre-built [`SkillSpec`](/api-reference/skills#skillspec) definitions defined inline or loaded via [`loadSkillFromDir()`](/api-reference/skills#loadskillfromdir).
    ::::

    ::::field{name="dirs" type="readonly string[]"}
    Directories scanned for `SKILL.md` folders at agent startup and whenever `agent.skills.refresh()` runs.
    ::::

    ::::field{name="mode" type="'on-demand' | 'eager'"}
    Default progressive disclosure mode across turns, typed as [`SkillMode`](/skills/modes-and-discovery). Default: `"on-demand"`.
    ::::

    ::::field{name="discovery" type="'system-prompt' | 'tool' | 'both'"}
    How on-demand skills are advertised: the `<available_skills>` XML catalog, the `list_skills` tool, or both. Default: `"system-prompt"`.
    ::::

    ::::field{name="validation" type="'strict' | 'lenient'"}
    Frontmatter and folder-name validation strictness. Default: `"strict"`.
    ::::

    ::::field{name="onInvalid" type="'throw' | 'warn'"}
    Whether an invalid folder inside `dirs` throws at startup or logs a warning and skips it. Default: `"throw"`.
    ::::

    ::::field{name="maxFiles" type="number"}
    Optional cap on indexed files per skill directory. Default: `Infinity`.
    ::::

    ::::field{name="overrides" type="Readonly<Record<string, LoadSkillOptions<TMeta>>>"}
    Per-skill [`LoadSkillOptions`](/api-reference/skills#loadskilloptions) overrides — covering `tools`, `eager`, and `scriptRunner` — keyed by directory basename when scanning `dirs`.
    ::::

    ::::field{name="formatPrompt" type="(skills: readonly SkillCatalogEntry[]) => string"}
    Custom formatter replacing the default `<available_skills>` XML catalog block.
    ::::

    ::::field{name="resourceParsers" type="SkillResourceParserOptions"}
    Byte, document, image, and audio parser limits for `read_skill_resource` and `agent.skills.readResource()`.
    ::::

    ::::field{name="scriptRunner" type="SkillScriptRunner<TMeta>"}
    Opt-in default script runner such as [`createLocalScriptRunner()`](/skills/scripts-and-security) for activated skills with `scripts/`. Omitted by default, leaving script execution completely disabled.
    ::::

    ::::field{name="toolPolicies" type="SkillOptions<TMeta>['toolPolicies']"}
    Execution policy overrides covering `cache`, `maxCalls`, `concurrency`, `stream`, `requireConfirmation`, `onConfirm`, and `maxResultTokens` for the four built-in skill tools.
    ::::
  :::
::

### `conversation` (`ConversationOptions`)

Enables persisted threads in the `conversations` and `messages` tables ([`ConversationOptions`](/agents/conversations)). Omit to keep the agent stateless.

::collapsible{name="ConversationOptions properties"}
  :::field-group
    ::::field{name="persist" type="boolean"}
    Persist user and assistant messages automatically. Default: `true` when `conversation` is provided; omit `conversation` to keep the agent stateless.
    ::::
  :::
::

### `runs` (`RunOptions`)

Routes every turn through the durable run system (`runs` table, lease heartbeats, and an event log backed by Redis or in-memory storage). Requires `conversation: { persist: true }`. Configure it through [`RunOptions`](/agents/agent-runs).

::collapsible{name="RunOptions properties"}
  :::field-group
    ::::field{name="kind" type="RunKind"}
    [`RunKind`](/api-reference/database#runkind) written to `runs.kind` for each turn. Default: `"chat"`.
    ::::

    ::::field{name="name" type="string"}
    Optional agent name stored in `runs.input.name` to distinguish multiple agents sharing one `kind`.
    ::::

    ::::field{name="registry" type="boolean"}
    Declared option in [`RunOptions`](/api-reference/agents#runoptions) for in-process replay. Currently, `createAgent()` always registers the run in the in-process registry whenever `runs` is configured.
    ::::
  :::
::

### `compaction` (`CompactionOptions`)

Summarizes older messages into a rolling `compacted_summary` once estimated history tokens exceed `tokenThreshold` ([`CompactionOptions`](/agents/compaction)). Requires `conversation`.

::note
`compaction` handles persisted history across turns. To keep a single long tool loop inside the context window while the turn is still running, configure [`model.tools.context`](/agents/context-management) instead. The two layers are independent and can be enabled together.
::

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

Checks recent stored exchanges by cosine similarity and reuses a near-identical reply before calling the model ([`SemanticCacheOptions`](/agents/semantic-caching)). Lookup is skipped when conversation persistence is off, when the turn includes file attachments, or when per-turn `input.skills` overrides are passed. When skills are configured, `run_skill_script` is also treated as a poison tool automatically.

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

Per-parser configuration ([`AttachmentOptions`](/agents/attachments)) for files passed in `input.files`. Documents and text files become `<file>` text parts, images become real `image_url` parts, and audio and MP4 video become a `<video_transcript>` text part. Global limits apply to every parser unless that parser overrides them, and each parser is a discriminated union on `enabled`.

::collapsible{name="AttachmentOptions properties"}
  :::field-group
    ::::field{name="documents" type="DocumentAttachmentOptions"}
    [`DocumentAttachmentOptions`](/api-reference/agents#documentattachmentoptions) config. Pass `{ enabled: false }` ([`DisabledAttachmentOptions`](/api-reference/agents#disabledattachmentoptions)) to skip document inputs with a warning. Enabled fields follow [`EnabledDocumentAttachmentOptions`](/api-reference/agents#enableddocumentattachmentoptions).
    ::::

    ::::field{name="images" type="ImageAttachmentOptions"}
    [`ImageAttachmentOptions`](/api-reference/agents#imageattachmentoptions) config. Pass `{ enabled: false }` to skip image inputs with a warning. Enabled fields follow [`EnabledImageAttachmentOptions`](/api-reference/agents#enabledimageattachmentoptions).
    ::::

    ::::field{name="audio" type="AudioAttachmentOptions"}
    [`AudioAttachmentOptions`](/api-reference/agents#audioattachmentoptions) config for audio clips and MP4 video. Pass `{ enabled: false }` to skip audio and video inputs with a warning. Enabled fields follow [`EnabledAudioAttachmentOptions`](/api-reference/agents#enabledaudioattachmentoptions). Audio and video are skipped when whisper.cpp is not configured, and M4A/MP4 files are also skipped when `extractor.ffmpegBin` is missing; the turn never throws for it.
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
    OpenAI [`ImageDetail`](/api-reference/agents#imagedetail) hint applied unless `images.imageDetail` overrides it. Default: `"auto"`.
    ::::

    ::::field{name="concurrency" type="number"}
    Batch width for images and audio. Each parser can override it.
    ::::
  :::
::

### `embedding` (`EmbeddingOptions`)

Reserved per-agent [`EmbeddingOptions`](/api-reference/agents#embeddingoptions) override shape preserved on `agent.config`. Currently, agent turns use the global `embeddingConfig` supplied to [`configuration()`](/configuration).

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

Every [`Agent<TMeta>`](/api-reference/agents#agent) exposes two execution methods, plus `mcp`, `skills`, `close()`, and `readonly config`.

::tabs
:::tabs-item{icon="i-lucide-radio" label="agent.chat() (Streaming)"}
`agent.chat(input)` returns `{ frames, done }`:

- **`frames`:** an `AsyncIterable` of [`SseFrame`](/api-reference/sse#sseframe) events emitted as the turn runs.
- **`done`:** a `Promise<ChatTurnResult>` that resolves when the turn finishes, aborts, or fails.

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
When `runs` is **not** configured, the tool loop starts lazily when the first frame is pulled from `stream.frames`. If you never iterate `stream.frames`, `stream.done` never resolves. Use `agent.complete()` whenever you only need the final result.
::::

:::

:::tabs-item{icon="i-lucide-check-circle" label="agent.complete() (Buffered)"}
`agent.complete(input)` drains the turn internally and resolves directly with [`ChatTurnResult`](/api-reference/agents#chatturnresult):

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

Every call to `agent.chat()` or `agent.complete()` accepts these request-scoped fields on [`ChatInput`](/api-reference/agents#chatinput):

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
    Manual [`HistoryMessage[]`](/api-reference/sse#historymessage) list used only for stateless agents (ignored when `conversation` is configured).
    ::::

    ::::field{name="files" type="readonly AttachmentInput[]"}
    [`AttachmentInput`](/agents/attachments) attachments for this turn. A plain `File` is classified by MIME type; use `{ type: "image" | "audio" | "document", source }` for URLs and raw bytes. Parsed documents and transcripts become text parts and images become `image_url` parts.
    ::::

    ::::field{name="runId" type="string"}
    Explicit run identifier when `runs` is enabled. Generated via `crypto.randomUUID()` when omitted.
    ::::

    ::::field{name="signal" type="AbortSignal"}
    Cancellation signal merged with the run's internal stop signal.
    ::::

    ::::field{name="model" type="Partial<Omit<ModelOptions, 'request'>>"}
    Per-turn [`ModelOptions`](/api-reference/agents#modeloptions) overrides (`request` remains agent-wide). Per-turn `input.model.tools` replaces matching agent-level groups. Passing `input.model.tools.media` replaces `model.tools.media` for that turn, so include every media branch you want to keep. This makes it straightforward to turn vision off when switching a conversation to a text-only model.
    ::::

    ::::field{name="meta" type="Partial<TMeta>"}
    Partial metadata shallow-merged over `AgentConfig.meta` for this turn's tool factories.
    ::::

    ::::field{name="skills" type="TurnSkillInput<TMeta>"}
    Per-turn [`TurnSkillInput`](/skills/turn-overrides#override-skills-per-turn) overrides covering `activate`, `only`, `exclude`, `mode`, and ephemeral `extra` skills. Passing `skills` skips semantic cache lookup for that turn, and `extra` skills never inherit `AgentConfig.skills.scriptRunner`.
    ::::

    ::::field{name="onConfirm" type="ToolConfirmationFn<TMeta>"}
    Per-turn [`ToolConfirmationFn`](/tools/confirmation-policy) callback `(toolName, args, ctx, execCtx) => boolean | Promise<boolean>` that overrides `AgentConfig.tools.onConfirm` for tools using `requireConfirmation` without their own `spec.onConfirm`.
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

```text
Information about the user:
- Locale: <user.locale>
- Timezone: <user.timezone>
- Geo: <user.geo>
- Current time: <user.currentDate>
- Other: <JSON array of user.other>
```

Only populated fields are included; if `input.user` has no populated fields, nothing is appended. Review [Modes & Discovery](/skills/modes-and-discovery#exact-prompts-and-runtime-notes-sent-to-the-model), [File Attachments](/agents/attachments#understand-what-the-model-receives), and [History Compaction](/agents/compaction#exact-prompts-injected-by-compaction) for skill blocks, attachments, and stored-summary prompt blocks. Read [Context Management](/agents/context-management), [Low-Level Tool Loop](/tools/tool-loop#injected-prompts-and-budget-messages), and [Structured Output](/agents/structured-output#exact-prompts-used-in-validated-json-mode) for in-flight context, tool-loop, and structured-output prompts.
::

#### `ChatInput.json` (`JsonOptions<S>`)

Requests raw JSON mode (`response_format: { type: "json_object" }`) or Zod-validated structured output with automatic repair retries via [`JsonOptions`](/agents/structured-output).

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

Live [`ChatStream`](/api-reference/agents#chatstream) handle returned by `agent.chat()`.

::collapsible{name="ChatStream properties"}
  :::field-group
    ::::field{name="frames" type="AsyncIterable<SseFrame>"}
    Live stream of [`SseFrame`](/api-reference/sse#sseframe) events for the turn, including any mid-call progress or custom events emitted by tools.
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
    Captured [`MessageTrace`](/api-reference/database#messagetrace) reasoning rounds, tool steps, and any fields contributed by configured `trace` extensions, or `null` if nothing was recorded.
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

## Runtime limits, fallbacks, and error frames

Understanding what happens when a turn hits a token cap, tool budget, or provider error keeps your UI and logs predictable instead of surprising you with a generic fallback message.

| Condition | What the runtime does | What your caller receives |
| --- | --- | --- |
| **Per-tool `maxCalls` exceeded** | Skips executing the handler and returns a `TOOL_LIMIT_REACHED` JSON error telling the model to answer using what it already has. | The turn continues; the model sees the tool error and produces its answer. |
| **Per-tool `maxResultTokens` exceeded** | Truncates the serialized result with a head-and-tail marker after `stream.serializeForModel` runs; for [`toolResult()`](/api-reference/tools#toolresult) outputs, enforces the combined cap across handler text and text attachment parts while leaving `image_url` parts untouched; `toolError()` envelopes stay valid JSON with their code and message. | The model and `onToolResult` receive the capped payload, while `tool_end.preview` still follows the tool's streaming policy. |
| **Tool image caps exceeded (`maxImagesPerRound` / `maxImagesPerTurn`)** | Keeps at most `maxImagesPerRound` images (default `4`) in one round's follow-up `user` message and at most `maxImagesPerTurn` images (default `8`) forwarded and persisted across the whole turn. | Extra images are omitted from vision delivery and `StoredToolStep.parts`, while their `<image ... />` text markers remain in the `role: "tool"` reply. |
| **Mid-turn context budget exceeded (`model.tools.context`)** | Prunes older tool results, optionally folds them into an in-memory rolling summary, then truncates kept results or base history as a last resort. Stored history and traces are untouched. | The guard compacts the prompt toward `contextWindow - reserveTokens`; `onCompact` receives a [`ToolContextCompactionInfo`](/api-reference/tools#toolcontextcompactioninfo) report. Tool schemas and image parts are fixed costs and are not shrunk. |
| **Global `model.tools.maxCalls` hit mid-round** | Skips remaining calls in that batch and sends `CALL_LIMIT_EXCEEDED` (`"Budget exhausted; this call was not executed."`) for each skipped call. | After the batch, the loop moves straight to the final synthesis call. |
| **Global `model.tools.maxRounds` or `maxCalls` exhausted** | Appends a trailing `system` synthesis prompt and runs one final answer completion with `tool_choice: "none"`. | Normal streamed `chunk` frames followed by `done` (unless the final call itself hits a limit). |
| **Token cap (`model.maxTokens` / `finish_reason === "length"`) or stream failure in `executeToolLoop()`** | Logs the underlying failure and catches it inside the streaming loop without exposing provider details. | Yields `{ type: "error", message: "I have gathered some information, but reached my internal processing limit before I could finish analyzing it. Please try asking a more specific question, and I will be happy to help." }`, then `{ type: "done" }`. `ChatTurnResult.error` is set and any active run is marked `"failed"`. |
| **Uncaught non-abort error escaping the tool loop** | Caught by `agent.chat()` so SSE responses terminate cleanly instead of hanging. | Yields `{ type: "error", message: "The agent encountered an error and could not complete." }`, then `{ type: "done" }`. `ChatTurnResult.error` contains the original `Error.message` and any active run is marked `"failed"`. |
| **Validated JSON turn failure (`json: { validate: true, schema }`)** | Marks any active durable run `"aborted"` or `"failed"` after repair retries are exhausted. | **Rethrows the error** instead of yielding an error frame, so callers never receive unvalidated data typed as `z.output<S>`. |

::tip
When a streaming turn unexpectedly emits `"I have gathered some information, but reached my internal processing limit..."`, check your logs first — the most common cause is `model.maxTokens` (default `8192`) being too small for a reasoning model whose thinking tokens plus answer exceed the cap (`finish_reason === "length"`). Raising `model.maxTokens` fixes it immediately.
::

### Transport-level request options (`model.request`)

Use `model.request` ([`ModelRequestOptions`](/api-reference/agents#modelrequestoptions)) to attach OpenAI SDK transport options (such as timeouts, retries, and custom headers) to every completion call. `createAgent()` binds these options once at construction for all turns and compaction calls, so you cannot override them per turn via `input.model`:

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

When `tools.mcp` is configured, `agent.mcp` exposes the live [`McpToolset`](/tools/mcp-tools) attached to the agent (otherwise it is `undefined`). Use it outside a turn to inspect connected servers, read resources or prompts, run health checks, or refresh server catalogs.

## Inspect and reload skills with `agent.skills`

When `skills` is configured, `agent.skills` exposes the live [`SkillToolset`](/skills/authoring-and-loading-skills#inspect-and-hot-reload-skills-at-runtime) attached to the agent, and remains `undefined` when no skills are configured. Read `agent.skills.catalog` to power `/skills` listings or slash-command pickers, call `agent.skills.readResource()` to read bundled files from backend code, or call `await agent.skills.refresh()` to reload edited `SKILL.md` directories and `loadSkillFromDir()` specs in place.

## Escape the abstraction (`agent.config`)

Every agent exposes `readonly config: AgentConfig<TMeta>` so you can inspect the resolved configuration or drop down to [`executeToolLoop()`](/tools/tool-loop), [`buildToolRegistry()`](/tools/tool-registry), and [`runAgentStream()`](/sse/event-sinks-and-agent-streams) directly whenever a route needs custom orchestration.

## Explore agent capabilities

::card-group
  :::card{icon="i-lucide-messages-square" title="Conversations" to="/agents/conversations"}
  Persist multi-turn threads, isolate users, and replay stored tool traces and attachment parts across turns.
  :::

  :::card{icon="i-lucide-minimize-2" title="History Compaction" to="/agents/compaction"}
  Keep long transcripts inside token budgets with watermarked rolling summaries and exact prompt control.
  :::

  :::card{icon="i-lucide-shield" title="Context Management" to="/agents/context-management"}
  Keep long tool loops inside the context window with stateless pruning, optional rolling summaries, and per-tool result caps.
  :::

  :::card{icon="i-lucide-braces" title="Structured Output" to="/agents/structured-output"}
  Request raw JSON mode or Zod-validated objects with automatic repair retries.
  :::

  :::card{icon="i-lucide-paperclip" title="File Attachments" to="/agents/attachments"}
  Attach documents, images, audio, and MP4 video, configure each parser, and control what the model receives and stores.
  :::

  :::card{icon="i-lucide-gauge" title="Semantic Caching" to="/agents/semantic-caching"}
  Serve near-identical repeated questions from a vector-backed cache with tenant scoping and exclusions for live-data tools.
  :::

  :::card{icon="i-lucide-plug" title="MCP Tools" to="/tools/mcp-tools"}
  Connect Streamable HTTP or local stdio MCP servers with namespacing, caching, and live `agent.mcp` access.
  :::

  :::card{icon="i-lucide-book-marked" title="Agent Skills" to="/skills"}
  Load `SKILL.md` playbooks, bundled reference files, opt-in helper scripts, and skill-unlocked tools on demand.
  :::

  :::card{icon="i-lucide-shield-check" title="Durable Agent Runs" to="/agents/agent-runs"}
  Back every agent turn with a database lease, shared event log, and client reattach support.
  :::

  :::card{icon="i-lucide-rocket" title="Production Agent & CLI Examples" to="/examples"}
  Browse runnable CLI, web server, and browser SSE client applications.
  :::
::
