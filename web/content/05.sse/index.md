---
title: Streaming & SSE
description: Stream agent turns, long-running workflows, and arbitrary application data over Server-Sent Events (SSE) using standard Web API streams.
navigation:
  icon: i-lucide-radio
seo:
  title: Streaming & SSE — Riavzon AI
  description: Choose the right @riavzon/ai SSE streaming builder for agent turns, workflows, static replies, and custom application streams.
---

Because `@riavzon/ai` never mounts HTTP routes or assumes a web framework, its streaming helpers return standard Web API `ReadableStream<Uint8Array>` bodies and plain header objects. Pass them directly to `new Response(...)` in Next.js, Nuxt, Hono, Bun, Deno, or Node.js HTTP handlers.

## Choose the right streaming helper

`@riavzon/ai` exports seven streaming builders covering simple chat turns, custom low-level pipelines, arbitrary application events, and cross-replica durable runs:

| Helper | Input | Default heartbeat | `id:` cursors | Durable / reattach | Client disconnect behavior | Best for |
| --- | --- | --- | --- | --- | --- | --- |
| [`framesToStream()`](/sse/streaming-agents-workflows-and-custom-data) | Any `AsyncIterable<SseFrame>` (including `agent.chat()` or a custom generator) | `10_000` ms | No | No incremental resume | Calls `onCancel()` and unwinds the iterator | Non-run [`createAgent()`](/agents) routes and custom streaming generators |
| [`runAgentStream()`](/sse/event-sinks-and-agent-streams) | `AsyncIterable<AgentEvent>`, [`EventSink`](/sse/event-sinks-and-agent-streams), [`TraceCollector`](/sse/trace-collection), and [`RequestAbort`](/sse/abort-and-cancellation) | `10_000` ms | No | No | Aborts the turn through `abort.abort()` | Custom low-level chat pipelines built without `createAgent()` |
| [`workflowStream()`](/sse/streaming-agents-workflows-and-custom-data) | `execute(emit) => Promise<SseFrame>` | `15_000` ms | No | No | Closes response (work runs to completion unless you wire an `AbortSignal`) | Straightforward long-running tasks that do not need client reconnect |
| [`workflowStreamWithRegistry()`](/runs/run-registry-and-reattachment) | `runId`, `kind`, `execute({ emit, signal })` | `10_000` ms | Yes | Yes (`streamFromRun` / `streamFromStore`) | Detaches reader while work keeps running until stopped via `run.controller` | Durable workflows launched from HTTP with reattach and stop controls |
| [`streamFromRun()`](/runs/run-registry-and-reattachment) | Local [`RunHandle`](/api-reference/runs#runhandle) from `getRun(runId)` | `10_000` ms | Yes | Yes (same-process replay + live tail) | Unsubscribes reader; run keeps executing | Durable `createAgent()` start routes and fast-path same-replica reattach |
| [`streamFromStore()`](/runs/run-registry-and-reattachment) | `runId`, `since`, `isRunAlive` | `10_000` ms | Yes | Yes (cross-replica replay + live tail) | Stops tail loop; run keeps executing | Reattach requests that land on another replica or after a restart |
| [`staticReplyStream()`](/sse/streaming-agents-workflows-and-custom-data) | `(conversationId, text)` | None | No | No | Closes immediately after `done` | Instant replay of semantically cached or precomputed chat replies |

## Stream an agent turn in five lines

For non-durable [`createAgent()`](/agents) endpoints, pass the async frame iterable from `agent.chat()` straight into [`framesToStream()`](/api-reference/sse#framestostream) alongside [`setSseHeaders()`](/api-reference/sse#setsseheaders):

```ts [src/routes/chat-sse.ts]
import { framesToStream, setSseHeaders } from "@riavzon/ai";

export async function POST(req: Request): Promise<Response> {
  const { message, userId, conversationId } = await req.json();
  const controller = new AbortController();

  const { frames } = await agent.chat({
    message,
    userId,
    conversationId,
    signal: controller.signal,
  });

  return new Response(
    framesToStream(frames, { onCancel: () => controller.abort() }),
    { headers: setSseHeaders() },
  );
}
```

Every frame arrives as a JSON-encoded `data:` event (`init`, `reasoning`, `tool_start`, `tool_end`, `chunk`, `error`, and `done`), accompanied by `: heartbeat` comment lines while the provider or a tool is busy.

## Explore streaming and SSE

::card-group
:::card{title="SSE Wire Format & Events" icon="i-lucide-file-json" to="/sse/sse-wire-format-and-events"}
Inspect `frame()`, `encode()`, `setSseHeaders()`, Node.js piping, and every built-in `AgentEvent` and `SseEvent` payload.
:::
:::card{title="Streaming Agents, Workflows & Custom Data" icon="i-lucide-waves" to="/sse/streaming-agents-workflows-and-custom-data"}
Stream agents, long-running workflows, static replies, or raw application data over SSE.
:::
:::card{title="Custom Stream Data & Events" icon="i-lucide-file-code-2" to="/sse/custom-stream-events"}
Define typed custom SSE payloads and workflow names via TypeScript declaration merging.
:::
:::card{title="Event Sinks & Agent Streams" icon="i-lucide-inbox" to="/sse/event-sinks-and-agent-streams"}
Buffer pre-stream events with `createEventSink()` and manage low-level stream lifecycles with `runAgentStream()`.
:::
:::card{title="Custom Chat Pipeline" icon="i-lucide-blocks" to="/sse/custom-chat-pipeline"}
Assemble attachments, persistence, caching, compaction, and tool execution without `createAgent()`.
:::
:::card{title="Trace Collection" icon="i-lucide-activity" to="/sse/trace-collection"}
Capture reasoning rounds, unredacted tool steps, and custom metadata with `TraceCollector` and `TraceExtension`.
:::
:::card{title="Abort & Cancellation" icon="i-lucide-octagon-x" to="/sse/abort-and-cancellation"}
Propagate HTTP disconnects across turns, tools, and workflows cleanly with `createRequestAbort()` and abort classifiers.
:::
:::card{title="Streaming & SSE API Reference" icon="i-lucide-book-open" to="/api-reference/sse"}
Browse full TypeScript signatures and parameter tables for every streaming helper.
:::
::
