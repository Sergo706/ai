---
title: API Reference
description: Complete index of every function, class, constant, Zod schema, and TypeScript type exported from the single @riavzon/ai entry point.
navigation:
  icon: i-lucide-book-open
seo:
  title: "API Reference — Riavzon AI"
  description: Complete root export index for all public @riavzon/ai functions, classes, constants, schemas, and TypeScript types organized by module.
---

Every symbol in this reference is exported directly from the root package `"@riavzon/ai"`. Subpath imports are not used — import high-level abstractions and low-level primitives from the same entry point.

Before calling any runtime API, initialize the library once at startup by calling [`configuration()`](/api-reference/configuration#configuration).

```ts [src/index.ts]
import {
  configuration,
  createAgent,
  executeToolLoop,
  AgenticWorkflowLoop,
  startRuns,
} from "@riavzon/ai";
```

## Reference modules

| Module                                                | Covers                                                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [Agents](/api-reference/agents)                       | `createAgent()`, turn inputs, turn results, attachment options, and agent configuration types. |
| [Tools](/api-reference/tools)                         | Core tool-loop and registry exports, tool media, mid-turn context guard, and schemas. |
| [MCP](/api-reference/mcp)                             | `createMcpToolset()`, transport configs, auth, progress, elicitation, caching, and health.     |
| [Agent Skills](/api-reference/skills)                 | `loadSkillFromDir()`, `loadSkillsFromDir()`, `createLocalScriptRunner()`, toolsets, and types. |
| [Streaming & SSE](/api-reference/sse)                 | SSE framing, stream builders, event sinks, tracing, abort control, and low-level chat helpers. |
| [RAG](/api-reference/rag)                             | `generateEmbedding()`, `generateMatchingEmbedding()`, `prepareScrape()`, adaptive filtering.   |
| [Workflow Agents](/api-reference/workflow-agents)     | `AgenticWorkflowLoop`, `WorkflowState`, `WorkflowAbortedError`, budgets, and adapter types.    |
| [Run System](/api-reference/runs)                     | `startRuns()`, recovery, resumers, run registry, event store, checkpoints, and `runWorkflow`.  |
| [Database & Models](/api-reference/database)          | Dialect helpers, conversation/document/run/lease/checkpoint models, and Kysely table schemas.  |
| [Utilities](/api-reference/utilities)                 | Schema repair, token/text/URL helpers, PDF/spreadsheet generators, file parsers, cosine math.  |
| [Configuration](/api-reference/configuration)         | `configuration()`, `getConfiguration()`, `aiClients()`, cache helpers, and `consoleLogger()`.  |

## Browse by module

::card-group
  :::card{title="Agents" icon="i-lucide-bot" to="/api-reference/agents"}
  `createAgent()`, turn inputs, stream handles, structured output, and attachment types.
  :::
  :::card{title="Tools" icon="i-lucide-wrench" to="/api-reference/tools"}
  `executeToolLoop()`, `buildToolRegistry()`, `toolResult()`, built-in tool factories, URL extraction, and schemas.
  :::
  :::card{title="MCP" icon="i-lucide-plug" to="/api-reference/mcp"}
  `createMcpToolset()`, HTTP and stdio configs, auth strategies, elicitation, caching, and health checks.
  :::
  :::card{title="Agent Skills" icon="i-lucide-book-marked" to="/api-reference/skills"}
  `loadSkillFromDir()`, `loadSkillsFromDir()`, `createLocalScriptRunner()`, `SkillSpec`, and turn bindings.
  :::
  :::card{title="Streaming & SSE" icon="i-lucide-radio" to="/api-reference/sse"}
  SSE encoders, stream builders, `TraceCollector`, `createRequestAbort()`, and chat pipeline helpers.
  :::
  :::card{title="RAG" icon="i-lucide-search" to="/api-reference/rag"}
  Embeddings, `prepareScrape()`, and `filterAdaptiveChunks()` exports and types.
  :::
  :::card{title="Workflow Agents" icon="i-lucide-git-branch" to="/api-reference/workflow-agents"}
  `AgenticWorkflowLoop`, `WorkflowState`, `WorkflowAbortedError`, and adapter interfaces.
  :::
  :::card{title="Run System" icon="i-lucide-activity" to="/api-reference/runs"}
  Startup recovery, resumers, in-process registry, event store, checkpoints, and `runWorkflow()`.
  :::
  :::card{title="Database & Models" icon="i-lucide-database" to="/api-reference/database"}
  Dialect helpers, Kysely schema interfaces, and conversation, document, and run model functions.
  :::
  :::card{title="Utilities" icon="i-lucide-toolbox" to="/api-reference/utilities"}
  `llmSchemaParser()`, text/token helpers, PDF/spreadsheet I/O, attachment parsers, and `WhisperCliRunner`.
  :::
  :::card{title="Configuration" icon="i-lucide-settings" to="/api-reference/configuration"}
  `configuration()`, `getConfiguration()`, `aiClients()`, cache helpers, and `Logger`.
  :::
::
