---
title: Workflow Agents
description: Build bounded, resumable multi-stage research and investigation pipelines with AgenticWorkflowLoop, typed adapters, strict budgets, and progress streaming.
navigation:
  icon: i-lucide-git-branch
seo:
  title: Workflow Agents & Agentic Loops — Riavzon AI
  description: Orchestrate six-stage AI research workflows from local knowledge and discovery through evaluation and synthesis with AgenticWorkflowLoop.
---

Standard single-prompt tool loops fit interactive chat, while deep research and multi-source audits need explicit stages, hard termination budgets, and mid-run checkpoints. [`AgenticWorkflowLoop`](/api-reference/workflow-agents#agenticworkflowloop) is a typed, budget-enforced state machine built for those pipelines.

## Choose the right pattern

[`runWorkflow()`](/runs/using-runs-with-chat-and-workflows) and `AgenticWorkflowLoop` solve different problems. `runWorkflow()` wraps any async function in leases, heartbeats, checkpoints, and crash recovery. `AgenticWorkflowLoop` is an optional discovery-and-evaluation engine you run inside `runWorkflow()` when the exact set of queries and targets is not known up front:

| Pattern | Use it when | Examples |
| --- | --- | --- |
| [`createAgent()`](/agents) | You need an interactive chat turn or bounded tool-calling loop. | Support chat, Q&A over docs, single-turn reports |
| [`runWorkflow()`](/runs/using-runs-with-chat-and-workflows) alone | Every step and target is known up front and must execute in order. | Fixed-list price monitors, scheduled site audits, batch jobs |
| [`AgenticWorkflowLoop`](/api-reference/workflow-agents#agenticworkflowloop) inside `runWorkflow()` | The job must search, judge evidence sufficiency, propose follow-up intents, and stop once it knows enough. | Deep research, market-wide discovery, competitive analysis |

Skip `AgenticWorkflowLoop` for deterministic pipelines. Running a plain checkpointed loop inside `runWorkflow()` avoids extra evaluator calls and keeps execution predictable.

## Lifecycle stages

Every `AgenticWorkflowLoop` run progresses through up to six deterministic stages, exiting early as soon as the `evaluator` declares evidence sufficient, a budget reaches its cap, no new sources remain, or `signal` aborts:

```text
1. seeds      ─► Execute optional pre-seeded targets (seedTargets) → evaluate → exit if sufficient
2. local      ─► Page through localKnowledge batches (skipped if skipLocal: true) → evaluate → exit if sufficient
3. cold start ─► Only if evidenceSet is empty and maxExternalRounds > 0: ask evaluator for initial intents
4. external   ─► Discover intents via externalDiscovery → executeBatch() → evaluate each round
5. critic     ─► Skipped if evidenceSet is empty; can trigger at most ONE refinement pass
6. final      ─► Skipped when context, localItems, and externalArtifacts are all empty (report stays undefined)
```

::warning
`AgenticWorkflowLoop` is a fully autonomous, non-interactive state machine. Once `loop.run()` starts, it executes to completion until `evaluator` marks evidence sufficient, a budget reaches its ceiling, no new sources remain, or `signal` aborts. There is no built-in pause or approval gate between stages. If your workflow requires human approval before continuing, finish the first run cleanly, persist its result in your application, collect the decision, and start a follow-up run once approved.
::

## Run result (`WorkflowRunResult`)

`loop.run()` always resolves to a structured [`WorkflowRunResult`](/api-reference/workflow-agents#workflowrunresult) — including when cancelled (`stopReason: "aborted"`), preserving all evidence gathered before cancellation:

| Field | Type | Description |
| --- | --- | --- |
| `isSufficient` | `boolean` | `true` when `evaluator` judged gathered evidence sufficient. |
| `source` | `"local" \| "external" \| "mixed" \| "none"` | Origin of accepted evidence. |
| `stopReason` | `"sufficient" \| "budget_exhausted" \| "no_new_sources" \| "aborted"` | Exact reason the loop terminated. |
| `context` | `string` | Concatenated accepted evidence blocks passed to final synthesis. |
| `localItems` | `TLocalItem[]` | Accepted items returned by `localKnowledge`. |
| `externalArtifacts` | `TExternalArtifact[]` | Raw artifacts pushed by `targetExecutor`. |
| `missingIntents` | `string[]` | Remaining unanswered intents when `isSufficient` is `false`. |
| `localSearches` | `number` | Number of local batches actually executed. |
| `externalRounds` | `number` | Number of external discovery rounds executed. |
| `criticNotes` | `string \| undefined` | Review notes from `critic`, when configured. |
| `errors` | `string[]` | Recoverable errors collected during discovery or execution. |
| `report` | `TReport \| undefined` | Output returned by `finalAnswer.synthesize()`, when configured and evidence exists. |

## Quick streaming wiring

Pass [`runProgressFrames()`](/sse/streaming-agents-workflows-and-custom-data) into `onProgress` inside [`workflowStream()`](/sse/streaming-agents-workflows-and-custom-data) so clients see every stage and target live:

```ts [src/stream-workflow.ts]
import {
  AgenticWorkflowLoop,
  runProgressFrames,
  setSseHeaders,
  workflowStream,
} from "@riavzon/ai";

export function streamResearch(query: string): Response {
  const stream = workflowStream({
    execute: async (emit) => {
      const progress = runProgressFrames(emit, { query, workflow: "research" });
      progress.onRunStarted(crypto.randomUUID());

      const loop = new AgenticWorkflowLoop({
        ...workflowConfig,
        query,
        onProgress: progress.onProgress,
      });

      const result = await loop.run();
      return { type: "research_result", result };
    },
  });

  return new Response(stream, { headers: setSseHeaders() });
}
```

## Explore workflow agents

::card-group
:::card{title="Workflow Adapters" icon="i-lucide-plug-zap" to="/workflow-agents/adapters"}
Implement all six typed adapters, `seedTargets`, `skipLocal`, and live progress emission.
:::
:::card{title="Budgets & Termination" icon="i-lucide-gauge" to="/workflow-agents/budgets-and-termination"}
Tune all ten `WorkflowBudgets` ceilings and understand intent lifecycle and termination invariants.
:::
:::card{title="Checkpoints & Resume" icon="i-lucide-rotate-ccw" to="/workflow-agents/checkpoints-and-resume"}
Persist `WorkflowCheckpoint` snapshots via `onCheckpoint`, restore via `resumeFrom`, and handle `WorkflowAbortedError`.
:::
:::card{title="Research Workflow Example" icon="i-lucide-flask-conical" to="/examples/research-workflow"}
Inspect a full multi-file `AgenticWorkflowLoop` combining vector search, adaptive extraction, critic review, and SSE.
:::
:::card{title="Workflow Agents API Reference" icon="i-lucide-book-open" to="/api-reference/workflow-agents"}
Review every exported class, adapter interface, and budget type.
:::
::
