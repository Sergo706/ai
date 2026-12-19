---
title: Tools
description: Give agents capabilities from built-in tools, custom per-request ToolSpec factories, and Streamable HTTP or local stdio Model Context Protocol (MCP) servers, or drive executeToolLoop() directly.
navigation:
  icon: i-lucide-wrench
seo:
  title: Tools, Registry & Tool Execution — Riavzon AI
  description: Overview of @riavzon/ai tools built-in and custom ToolSpec tools, MCP servers, policies, and executeToolLoop().
---

Tools in `@riavzon/ai` share one contract — [`ToolSpec<TMeta>`](/api-reference#toolspec) — whether a tool comes from the built-in catalog, your own application code, or an HTTP or local stdio MCP server.

Instead of sharing global handlers across users, each `ToolSpec` provides a `make(ctx)` factory. On every turn, [`buildToolRegistry()`](/tools/tool-middlewares) creates fresh handlers for the current `{ userId, conversationId, meta }` and wraps them in a predictable middleware chain: **call limit ([`limitTool`](/tools/tool-middlewares)) → response cache ([`withToolCache`](/tools/tool-middlewares)) → confirmation ([`confirmTool`](/tools/confirmation-policy)) → usage tracking ([`trackTool`](/tools/tool-middlewares))**.

## Understand the tool middleware chain

When `buildToolRegistry(ctx, specs, options)` builds handlers for a turn, it wraps each tool in a fixed order from inside out:

1. **Base handler (`spec.make(ctx)`)**: Captures the current `userId`, `conversationId`, and host `meta`.
2. **Call limit (`limitTool`)**: When `spec.maxCalls` is set, stops extra calls past the limit and returns a `TOOL_LIMIT_REACHED` error telling the model to answer using the results it already has.
3. **Response cache (`withToolCache`)**: When `spec.cache` is set, caches successful responses by tool name, scope, and normalized arguments. Failed calls are never cached.
4. **Confirmation check (`confirmTool`)**: When `spec.onConfirm` or `spec.requireConfirmation` applies, calls your per-tool `spec.onConfirm` hook or falls back to the turn or agent `onConfirm` callback before running the tool. Denied calls return `USER_DENIED`, and missing callbacks block the call with `CONFIRMATION_REQUIRED`.
5. **Usage tracking (`trackTool`)**: Adds the tool name to `registry.usedTools` so `toolsUsed` on [`ChatTurnResult`](/api-reference#chatturnresult) records every tool the model called, including cache hits.

::note
Because caching wraps the call limit, repeated cached answers never count against `maxCalls`, and failed results never enter the cache. Because confirmation runs outside both, denied calls never count against `maxCalls` or return cached values — and if an uncached tool has already reached `maxCalls`, `@riavzon/ai` returns `TOOL_LIMIT_REACHED` immediately without prompting the user. See [Tool Middlewares](/tools/tool-middlewares) for details.
::

::note
During normal tool-calling rounds that stay within budget, `@riavzon/ai` adds **no** hidden `system` prompts — only your tool definitions and tool results go to the model, and no built-in tool makes hidden LLM calls. `@riavzon/ai` adds extra prompts or tool-role error messages in only three cases:

- **Tool-loop budget reached:** [`executeToolLoop()`](/tools/tool-loop) adds a trailing `{ role: "system" }` synthesis prompt when round or call budgets run out (or when no tools are configured), and returns `CALL_LIMIT_EXCEEDED` `role: "tool"` messages for skipped calls (see [Injected prompts and error messages](/tools/tool-loop#injected-prompts-and-error-messages)).
- **Per-tool call limit (`limitTool`):** Reaching `ToolSpec.maxCalls` returns a `TOOL_LIMIT_REACHED` `role: "tool"` message telling the model not to call the tool again (see [Handle tool errors and troubleshoot issues](/tools/custom-tools#handle-tool-errors-and-troubleshoot-issues)).
- **Confirmation check (`confirmTool`):** Denying a gated tool returns a `USER_DENIED` `role: "tool"` message telling the model to ask for an alternative or stop, and missing `onConfirm` callbacks return `CONFIRMATION_REQUIRED` (see [Confirmation Policy](/tools/confirmation-policy)).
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
    tools: { maxRounds: 6, maxCalls: 15 },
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

## Explore tool guides

Combine built-in tools, custom specs, and MCP servers inside `createAgent({ tools })`, or assemble them directly with `buildToolRegistry()`.

::card-group
:::card
---

icon: i-lucide-box
title: Built-in Tools
to: /tools/built-in-tools
---

Enable nine ready-to-use tools covering math, document retrieval, URL extraction, and file generation.
:::

:::card
---

icon: i-lucide-code
title: Custom Tools & Registry
to: /tools/custom-tools
---

Build typed per-request tools with `ToolSpec`, Zod validation, `toolError()`, and streaming rules.
:::

:::card
---

icon: i-lucide-shield-check
title: Confirmation Policy
to: /tools/confirmation-policy
---

Ask users for approval before tools run using per-tool hooks, shared callbacks, and CLI or web/SSE prompts.
:::

:::card
---

icon: i-lucide-layers
title: Tool Middlewares
to: /tools/tool-middlewares
---

Follow the built-in middleware order, write reusable `ToolSpec` wrappers, and compose low-level tool helpers.
:::

:::card
---

icon: i-lucide-plug
title: MCP Tools
to: /tools/mcp-tools
---

Connect Streamable HTTP or local stdio MCP servers with auth, namespacing, and shared policies.
:::

:::card
---

icon: i-lucide-repeat
title: Low-Level Tool Loop
to: /tools/tool-loop
---

Run the streaming or non-streaming tool loop directly in your own AI client without `createAgent()`.
:::

:::card
---

icon: i-lucide-chef-hat
title: Tool Recipes & Standalone Client
to: /tools/tool-recipes
---

Follow complete multi-file examples covering custom tools, confirmation prompts, and a standalone `executeToolLoop()` client.
:::
::
