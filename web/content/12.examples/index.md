---
title: Examples
description: Complete, runnable end-to-end applications and multi-file recipes covering agents, tools, RAG, workflow agents, and durable runs.
navigation:
  icon: i-lucide-rocket
seo:
  title: "Examples — Riavzon AI"
  description: Runnable @riavzon/ai applications and multi-file recipes for CLI chat, production SSE web apps, custom tools, RAG servers, research workflows, and durable runners.
---

Use these complete, copy-pasteable applications to see how `@riavzon/ai` primitives connect end-to-end. Each page focuses on one runnable app or architecture so you can lift the files directly into your project.

## Choose an example

| Example                                                                   | What it builds                                                                                           | Infrastructure needed           |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------- |
| [Interactive CLI Chat App](/examples/cli-chat-app)                        | Full terminal assistant with SQLite RAG ingestion, `/resume`, confirmation-gated bash tool, stdio MCP, and live Markdown rendering. | SQLite file + OpenAI API key    |
| [Production Support Agent & Web App](/examples/production-agent-web-app)  | Full agent with MCP, attachments, durable runs, Web/Node SSE routes, Reattach/Stop/Retry, and UI clients. | PostgreSQL + Redis + OpenAI key |
| [Production Custom Tool](/examples/production-custom-tool)                | Multi-file custom `ToolSpec` with Zod validation, normalized caching, Markdown serialization, and caps.  | In-memory SQLite + OpenAI key   |
| [Standalone Tool-Loop Client](/examples/standalone-tool-loop-client)      | Zero-infrastructure script combining `buildToolRegistry()`, MCP, and `executeToolLoop()` directly.       | OpenAI-compatible endpoint      |
| [Tool Confirmation Agent](/examples/tool-confirmation-agent)              | Catalog operations agent mixing read-only tools, per-tool approval, shared fallback, and turn overrides. | In-memory SQLite + OpenAI key   |
| [Multi-Tenant RAG Server](/examples/multi-tenant-rag-server)              | Upload-to-chat and crawl-filter-persist RAG server with tenant-scoped `search_db` and `get_document`.    | PostgreSQL + OpenAI key         |
| [Research Workflow Agent](/examples/research-workflow)                    | 5-file `AgenticWorkflowLoop` combining local vector search, web extraction, critic review, and SSE.      | PostgreSQL/SQLite + search API  |
| [Durable Workflow Runner](/examples/durable-workflow-runner)              | 11-file production Run System layout with boot sequencing, named/kind resumers, and HTTP control routes. | PostgreSQL + Redis + OpenAI key |
| [Skills-Enabled Agent](/examples/skills-enabled-agent)                    | Interactive CLI assistant combining `SKILL.md`, bundled references and scripts, unlocked tools, `/skill` activation, and live reload. | SQLite file + OpenAI API key    |

## Browse all examples

::card-group
  :::card{title="Interactive CLI Chat App" icon="i-lucide-terminal" to="/examples/cli-chat-app"}
  Consume `agent.chat()` frames in a terminal with SQLite history, semantic caching, and `Ctrl+C` cancellation.
  :::
  :::card{title="Production Support Agent & Web App" icon="i-lucide-globe" to="/examples/production-agent-web-app"}
  Wire Postgres, Redis, MCP, attachments, durable runs, HTTP SSE routes, and React/Vue/Raw JS clients.
  :::
  :::card{title="Production Custom Tool" icon="i-lucide-wrench" to="/examples/production-custom-tool"}
  Split schema, handler, and `ToolSpec` across modules with Zod validation, caching, and manual wrapper composition.
  :::
  :::card{title="Standalone Tool-Loop Client" icon="i-lucide-cpu" to="/examples/standalone-tool-loop-client"}
  Run built-in, custom, and MCP tools directly through `buildToolRegistry()` and `executeToolLoop()`.
  :::
  :::card{title="Tool Confirmation Agent" icon="i-lucide-shield-check" to="/examples/tool-confirmation-agent"}
  Combine per-tool approval prompts, agent-wide confirmation fallbacks, and per-turn overrides.
  :::
  :::card{title="Multi-Tenant RAG Server" icon="i-lucide-database" to="/examples/multi-tenant-rag-server"}
  Ingest uploaded files and crawled web pages with adaptive chunk filtering and user-scoped retrieval tools.
  :::
  :::card{title="Research Workflow Agent" icon="i-lucide-flask-conical" to="/examples/research-workflow"}
  Build a multi-stage research loop with local RAG, web extraction, structured LLM stages, and SSE streaming.
  :::
  :::card{title="Durable Workflow Runner" icon="i-lucide-git-branch" to="/examples/durable-workflow-runner"}
  Wire boot recovery, named and dedicated-kind resumers, shared `runWorkflow()` runners, and control endpoints.
  :::
  :::card{title="Skills-Enabled Agent" icon="i-lucide-book-marked" to="/examples/skills-enabled-agent"}
  Load `SKILL.md` playbooks on demand with bundled references, scripts, dynamic `cwd`, skill-unlocked tools, and live `refresh()`.
  :::
::
