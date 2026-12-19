---
title: Run System
description: Execute durable, crash-resilient, multi-replica agent turns and long workflows with SQLite/PostgreSQL leases, Redis Stream replay, and automatic recovery sweeps.
navigation:
  icon: i-lucide-activity
seo:
  title: Durable Run System & Leases — Riavzon AI
  description: "Architecture guide for the @riavzon/ai Run System: detached execution, lease heartbeats, SSE reattachment, and crash recovery."
---

Browser tabs reload, mobile connections drop, and container orchestrators restart pods mid-generation. `@riavzon/ai` includes a **Run System** that decouples AI execution from individual HTTP requests:

- **Detached execution**: Chat turns and long workflows continue executing even if the user closes the browser tab.
- **Cross-replica replay & reattach**: Every emitted SSE frame carries a strictly increasing stream cursor (`id: <ms>-<seq>`) mirrored into Redis Streams (or in-process memory in single-node deployments), so reconnecting clients resume from the exact token they last saw — even behind a load balancer.
- **Lease-based ownership**: A database lease on the `runs` table with periodic heartbeats guarantees at most one process executes a run at a time.
- **Automatic crash recovery**: When a worker process dies, a periodic sweeper detects expired leases and hands checkpointed runs to registered resumers.

## Architecture overview

```text
HTTP Request ──► Replica A
                   ├─ Creates row in `runs` (status="running", owner=INSTANCE_ID)
                   ├─ Heartbeats `runs.claimed_at` every 15s (lease TTL = 60s)
                   ├─ Publishes frames to local run registry + shared event store
                   └─ Writes checkpoints to `runs.checkpoint` between workflow stages

Client Reconnects ──► Replica B (with Last-Event-ID)
                   ├─ Local `getRun(runId)` hit? ──► `streamFromRun()`
                   └─ Owned by another replica?  ──► `streamFromStore()`

Worker Crash ──► Replica B Recovery Sweep
                   ├─ Finds expired/interrupted rows
                   ├─ Routes `(row.kind, row.input.name)` to `findRunResumer()`
                   └─ Atomically re-claims row via `claimRun()` & resumes from checkpoint
```

## Choose how to run durable work

| Mode | Entry point | Auto-resumed on crash? | Best for |
| --- | --- | --- | --- |
| **Durable chat** | [`createAgent({ conversation: { persist: true }, runs: ... })`](/runs/using-runs-with-chat-and-workflows) | No (users retry from UI) | Chat UIs that survive page reloads with Stop buttons and live reattach. |
| **Durable workflows** | [`runWorkflow()`](/runs/using-runs-with-chat-and-workflows) + [`registerRunResumer()`](/runs/recovery-and-retries) | Yes (when checkpointed) | Multi-minute deterministic pipelines or [`AgenticWorkflowLoop`](/workflow-agents) runs. |
| **Custom workers** | [`createRun()`](/database/run-models) + [`claimRun()`](/runs/leases-and-cancellation) + [`pumpRun()`](/runs/run-registry-and-reattachment) | Optional (wire your own resumer) | Bespoke background jobs needing direct lease, registry, and event-store control. |

## Boot the Run System (`startRuns`)

Register every workflow resumer first, then call [`startRuns()`](/api-reference/runs#startruns) **once per process** after [`configuration()`](/configuration) completes:

```ts [src/boot.ts]
import OpenAI from "openai";
import { Pool } from "pg";
import Redis from "ioredis";
import { configuration, registerRunResumer, startRuns } from "@riavzon/ai";
import { runProductResearch } from "./runners/productRunner";

// 1. Initialize database, Redis, and AI clients
await configuration({
  openAiConfig: new OpenAI({ apiKey: process.env.OPENAI_API_KEY! }),
  embeddingConfig: {
    retrievalModel: "text-embedding-3-small",
    matchingModel: "text-embedding-3-small",
    dimensions: 1536,
  },
  db: new Pool({ connectionString: process.env.DATABASE_URL! }),
  redis: new Redis(process.env.REDIS_URL!),
});

// 2. Register all custom workflow resumers before starting recovery
registerRunResumer({
  kind: "workflow",
  name: "research-product",
  adopt: async (row) => {
    await runProductResearch({
      query: row.query,
      productName: row.query,
      userId: row.user_id ?? undefined,
      conversationId: row.conversation_id ?? undefined,
      resumeRunId: row.id,
    });
  },
});

// 3. Reconcile stale runs left by previous processes and start the recovery sweeper
const stopRuns = startRuns();

// 4. Clean up timers on shutdown
process.on("SIGTERM", () => {
  stopRuns();
  process.exit(0);
});
```

::warning
Calling `startRuns()` before `configuration()` throws because database access is required to reconcile stale leases. Register every resumer *before* calling `startRuns()` so the first recovery tick sees all runners.
::

## Run statuses & kinds

| Status | Meaning | Eligible for automatic recovery? | Eligible for [`retryRun()`](/runs/recovery-and-retries)? |
| --- | --- | --- | --- |
| `running` | Actively claimed by a live process (or awaiting stale-lease detection after crash). | Yes, once `claimed_at` expires past `leaseTtlMs`. | No (returns `already_running`). |
| `interrupted` | Worker stopped or transient error occurred while a checkpoint existed. | Yes, when a checkpoint exists and attempts remain below `maxResumeAttempts`. | Yes. |
| `finished` | Completed normally. | No. | No. |
| `aborted` | Cancelled by user ([`requestAbort()`](/runs/leases-and-cancellation) / `AbortSignal`). | No. | Yes (explicit user retry). |
| `failed` | Ended with a non-transient error or exhausted attempts. | No. | Yes (explicit user retry). |

[`RunKind`](/api-reference/database#runkind) defaults to `"chat"` and `"workflow"`, and you can add custom kinds via [`RunKindRegistry`](/database#extend-runkindregistry). Because multiple workflows often share `kind: "workflow"`, each distinguishes itself with `name` (stored at `runs.input.name`).

## Explore the Run System

::card-group
:::card{title="Using Runs with Chat & Workflows" icon="i-lucide-play-circle" to="/runs/using-runs-with-chat-and-workflows"}
Step-by-step walkthroughs for durable chat turns, `runWorkflow()`, and direct low-level workers.
:::
:::card{title="Leases & Cancellation" icon="i-lucide-shield-check" to="/runs/leases-and-cancellation"}
Coordinate SQL ownership with `claimRun()`, heartbeats, fenced writes, and cross-replica `requestAbort()`.
:::
:::card{title="Recovery & Retries" icon="i-lucide-refresh-cw" to="/runs/recovery-and-retries"}
Register crash resumers, tune recovery sweeps, and handle manual user retries via `retryRun()`.
:::
:::card{title="Run Registry & Reattachment" icon="i-lucide-radio-tower" to="/runs/run-registry-and-reattachment"}
Use the in-memory run registry, `workflowStreamWithRegistry()`, `streamFromRun()`, and `streamFromStore()`.
:::
:::card{title="Event Store & Cursors" icon="i-lucide-list-ordered" to="/runs/event-store-and-cursors"}
Work with `<ms>-<seq>` cursor IDs, `appendEvent()`, `readPage()`, `tailRun()`, and trimmed-cursor handling.
:::
:::card{title="Checkpoints & Error Handling" icon="i-lucide-bookmark-check" to="/runs/checkpoints-and-error-handling"}
Version workflow checkpoints (`checkpoint`, `parseCheckpoint`, `restore`) and classify abort vs. transient errors.
:::
:::card{title="Durable Workflow Runner Example" icon="i-lucide-code" to="/examples/durable-workflow-runner"}
Inspect a complete 11-file production layout covering boot, resumers, runners, and HTTP routes.
:::
:::card{title="Run System API Reference" icon="i-lucide-book-open" to="/api-reference/runs"}
Browse every exported run, registry, event-store, and checkpoint signature.
:::
::
