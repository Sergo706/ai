---
title: Tools
description: Give agents capabilities from built-in tools, custom per-request ToolSpec factories, and Streamable HTTP or local stdio MCP servers, or drive executeToolLoop() directly.
navigation:
  icon: i-lucide-wrench
seo:
  title: Tools, Registry & Tool Execution — Riavzon AI
  description: Overview of @riavzon/ai built-in tools, custom ToolSpec tools, tool registries, MCP servers, confirmation policies, and executeToolLoop().
---

Tools in `@riavzon/ai` share one contract — [`ToolSpec<TMeta>`](/api-reference/tools#toolspec) — whether a tool comes from the built-in catalog, your own application code, or an HTTP or local stdio MCP server.

Instead of sharing global handlers across users, each `ToolSpec` provides a `make(ctx)` factory. On every turn, [`buildToolRegistry()`](/tools/tool-registry) creates fresh handlers for the current `{ userId, conversationId, meta }` and wraps them in a predictable middleware chain: **call limit ([`limitTool()`](/tools/tool-middlewares)) → response cache ([`withToolCache()`](/tools/tool-middlewares)) → confirmation ([`confirmTool()`](/tools/confirmation-policy)) → usage tracking ([`trackTool()`](/tools/tool-middlewares))**.

## Understand the tool middleware chain

When `buildToolRegistry()` builds handlers for a turn, it wraps each tool in a fixed order from inside out:

1. **Base handler (`spec.make(ctx)`):** Captures the current `userId`, `conversationId`, and host `meta`.
2. **Call limit (`limitTool()`):** When `spec.maxCalls` is set, stops extra calls past the limit and returns a `TOOL_LIMIT_REACHED` error telling the model to answer using the results it already has.
3. **Response cache (`withToolCache()`):** When `spec.cache` is set, caches successful responses by tool name, scope, and normalized arguments. Failed calls are never cached.
4. **Confirmation check (`confirmTool()`):** When `spec.onConfirm` or `spec.requireConfirmation` applies, calls your per-tool `spec.onConfirm` hook or falls back to the turn or agent `onConfirm` callback before running the tool. Denied calls return `USER_DENIED`, and missing callbacks block the call with `CONFIRMATION_REQUIRED`.
5. **Usage tracking (`trackTool()`):** Adds the tool name to `registry.usedTools` so `toolsUsed` on [`ChatTurnResult`](/api-reference/agents#chatturnresult) records every tool the model called, including cache hits.

::note
During normal tool-calling rounds that stay within budget, `@riavzon/ai` adds **no** hidden `system` prompts — only your tool definitions and tool results go to the model, and no built-in tool makes hidden LLM calls. Extra prompts or synthetic tool messages appear only when limits trigger, such as a per-tool cap ([`limitTool()`](/tools/custom-tools#limits-fallbacks-and-yielded-error-messages)) or a global loop budget ([`executeToolLoop()`](/tools/tool-loop#injected-prompts-and-budget-messages)). The confirmation check ([`confirmTool()`](/tools/confirmation-policy)) and the stateless [Context Management](/agents/context-management) guard can also add messages.
::

## Combine all three sources in `createAgent()`

Pass built-in tools, custom specs, and MCP server configs together under `tools`:

```ts [src/tools-combined.ts]
import { createAgent, searchDb, type ToolSpec } from "@riavzon/ai";

interface AppMeta {
  orgId: string;
}

const getInvoice: ToolSpec<AppMeta> = {
  name: "get_invoice",
  definitions: {
    type: "function",
    function: {
      name: "get_invoice",
      description: "Fetch an invoice by ID for the current organization.",
      parameters: {
        type: "object",
        properties: { invoiceId: { type: "string" } },
        required: ["invoiceId"],
      },
    },
  },
  cache: { ttl: 600, scoped: true },
  maxCalls: 3,
  maxResultTokens: 8_000,
  make:
    (ctx) =>
    async ({ invoiceId }) => ({
      invoiceId: String(invoiceId),
      orgId: ctx.meta?.orgId,
      amountUsd: 240,
    }),
};

export const agent = await createAgent<AppMeta>({
  model: {
    model: "gpt-4o-mini",
    tools: {
      maxRounds: 6,
      maxCalls: 15,
      context: { contextWindow: 128_000, reserveTokens: 16_000 },
    },
  },
  systemInstructions:
    "Help users inspect invoices, documents, and external tools.",
  tools: {
    common: [
      "calculator",
      { name: "search_db", make: (ctx) => searchDb(ctx.userId) },
      { name: "get_document", maxCalls: 4 },
    ],
    specs: [getInvoice],
    mcp: [
      {
        namespace: "github",
        url: "https://mcp.example.com/github",
        auth: { type: "bearer", token: process.env.MCP_TOKEN! },
        policy: { concurrency: 2, cache: { ttl: 300 } },
      },
    ],
  },
});
```

::warning
Every tool name across `tools.common`, `tools.specs`, and `tools.mcp` must be unique. [`createAgent()`](/agents) validates for collisions at construction time and throws if two sources claim the same tool name.
::

## Keep long tool loops inside the context window

Each tool round adds the model's tool calls plus every tool result to the prompt, so a long loop can grow past the model window even when stored history is compacted. Enable `model.tools.context` to run the stateless [Context Management](/agents/context-management) on every round, and set `maxResultTokens` on tools ([Custom Tools](/tools/custom-tools#cap-oversized-tool-results-with-maxresulttokens)) so one large payload cannot dominate a round. Both settings are optional and work in stateless agents and standalone [`executeToolLoop()`](/tools/tool-loop) calls.

## Return images, documents, audio, and video from tools

Custom tools can return binary files alongside text using [`toolResult()`](/api-reference/tools#toolresult). Enable `model.tools.media` ([`ToolLoopMediaOptions`](/api-reference/tools#toolloopmediaoptions)) to parse tool-returned documents, audio, and MP4 video into text and forward images to vision-capable models. Text-only models stay safe by default because every media branch starts off. Read [Tool Media & Vision](/tools/tool-media) for the full configuration and replay guide.

## Explore tool guides

::card-group
  :::card{icon="i-lucide-box" title="Built-in Tools" to="/tools/built-in-tools"}
  Enable nine ready-to-use tools covering math, document retrieval, URL extraction, and file generation.
  :::

  :::card{icon="i-lucide-code" title="Custom Tools" to="/tools/custom-tools"}
  Define typed `ToolSpec` tools with Zod validation, `toolError()`, streaming rules, and limit behaviors.
  :::

  :::card{icon="i-lucide-package" title="Tool Registry" to="/tools/tool-registry"}
  Use `buildToolRegistry()`, `resolveCommonTools()`, and `buildToolDefinitions()` outside `createAgent()`.
  :::

  :::card{icon="i-lucide-shield-check" title="Confirmation Policy" to="/tools/confirmation-policy"}
  Ask users for approval before tools run using per-tool hooks, shared callbacks, and CLI or web prompts.
  :::

  :::card{icon="i-lucide-layers" title="Tool Middlewares" to="/tools/tool-middlewares"}
  Follow the built-in middleware order, write reusable `ToolSpec` wrappers, and compose wrappers manually.
  :::

  :::card{icon="i-lucide-plug" title="MCP Tools" to="/tools/mcp-tools"}
  Connect Streamable HTTP or local stdio MCP servers with auth, namespacing, and shared policies.
  :::

  :::card{icon="i-lucide-repeat" title="Low-Level Tool Loop" to="/tools/tool-loop"}
  Run the streaming or non-streaming tool loop directly in your own AI client without `createAgent()`.
  :::

  :::card{icon="i-lucide-image" title="Tool Media & Vision" to="/tools/tool-media"}
  Return images, PDFs, spreadsheets, audio, and MP4 video with `toolResult()`, and enable vision for tool images with `model.tools.media`.
  :::

  :::card{icon="i-lucide-rocket" title="Tool Examples" to="/examples/production-custom-tool"}
  Browse multi-file custom tool, standalone client, and confirmation agent applications.
  :::
::
