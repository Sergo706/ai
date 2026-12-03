---
title: Workflow Agents
description: Build bounded, resumable multi-stage research and investigation pipelines with AgenticWorkflowLoop, typed adapters, strict budgets, and progress streaming.
navigation:
  icon: i-lucide-git-branch
seo:
  title: Workflow Agents & Agentic Loops — Riavzon AI
  description: Orchestrate multi-stage AI workflows across local knowledge, discovery, execution, evaluation, critique, and synthesis with AgenticWorkflowLoop in @riavzon/ai.
---

Standard single-prompt tool loops are great for interactive chat, but deep research, competitive analysis, or multi-source audits require explicit stages, deduplicated intent tracking, hard termination guarantees, and durable mid-run checkpoints. `AgenticWorkflowLoop` is a typed, budget-enforced state machine built specifically for those workflows.

## Choose the right pattern

`runWorkflow()` and `AgenticWorkflowLoop` serve different roles. `runWorkflow()` adds durability—leases, heartbeats, checkpoints, and crash recovery—around any async function. `AgenticWorkflowLoop` is an optional discovery-and-evaluation engine you run inside `runWorkflow()` when a task cannot follow a fixed script.

| Pattern                                      | Use it when                                                                                                  | Examples                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `createAgent()`                              | You want an interactive chat turn or bounded tool-calling loop.                                              | Support chat, Q&A over docs, single-turn reports                  |
| `runWorkflow()` alone                        | The steps are known up front and every item must run in order.                                               | Fixed-list price monitors, scheduled site audits, batch jobs      |
| `AgenticWorkflowLoop` inside `runWorkflow()` | The job must search, judge evidence sufficiency, generate follow-up queries, and stop once it knows enough.  | Deep research, market-wide price discovery, competitive analysis  |

Skip `AgenticWorkflowLoop` for deterministic pipelines. Running a plain checkpointed loop inside [`runWorkflow()`](/runs/checkpoints-and-workflows) avoids extra evaluator LLM calls and keeps execution predictable.

## Lifecycle stages

Every `AgenticWorkflowLoop` run progresses through six deterministic steps, stopping early as soon as the `evaluator` declares evidence sufficient, a budget hits its ceiling, no new sources remain, or `signal` aborts:

```text [Execution Flow]
1. seeds      ─► Execute optional pre-seeded targets (seedTargets) → evaluate → early exit if sufficient
2. local      ─► Page through localKnowledge batches (skipped if skipLocal: true) → evaluate → early exit if sufficient
3. cold start ─► Only if evidenceSet is empty and maxExternalRounds > 0: evaluate(..., coldStart = true) to generate initial intents (falls back to [transformIntent(query) ?? query])
4. external   ─► Discover intents via externalDiscovery → executeBatch() → evaluate each round
5. critic     ─► Skipped if evidenceSet is empty; can request at most ONE refinement pass (resets contextIsSufficient = false first)
6. final      ─► Skipped automatically when context, localItems, and externalArtifacts are all empty (leaving report undefined)
```

Each stage records progress into `WorkflowState`, emits structured `WorkflowProgressEvent` updates via `onProgress`, and snapshots resumable `WorkflowCheckpoint` payloads via `onCheckpoint`.

::warning
`AgenticWorkflowLoop` is a fully autonomous, non-interactive state machine. Once `loop.run()` starts, it executes all configured stages to completion until `evaluator` marks evidence sufficient, a budget reaches its limit, no new sources remain, or `signal` aborts. There is no built-in pause, approval gate, or interactive user-input step between stages. If your workflow requires human approval before continuing or performing side effects, split it into separate runs gated by your application layer (and optionally persist intermediate outputs in your own database or run checkpoint).
::

## Build a research workflow

Combine `fetchRelevantChunks()`, `extractManyWithSummarize()`, and stateless `createAgent()` instances inside `new AgenticWorkflowLoop(config)`. Only external web search remains bring-your-own because search vendors vary by project.

::code-collapse{name="src/research-workflow.ts"}

```ts [src/research-workflow.ts]
import {
  AgenticWorkflowLoop,
  createAgent,
  extractManyWithSummarize,
  fetchRelevantChunks,
  generateEmbedding,
  type AgenticWorkflowConfig,
  type RelevantChunk,
  type SummarizeExtraction,
  type WorkflowBudgets,
} from "@riavzon/ai";
import { z } from "zod";
import { searchWeb, type SearchTarget } from "./searchProvider";

interface ScrapedPage {
  url: string;
  markdown: string;
}

interface ResearchReport {
  summary: string;
  sources: string[];
}

const EvaluatorVerdictSchema = z.object({
  isSufficient: z.boolean(),
  nextIntents: z.array(z.string().min(2)).max(3),
});

const budgets: WorkflowBudgets = {
  maxLocalRounds: 3,
  maxExternalRounds: 4,
  localBatchSize: 8,
  maxIntentsPerRound: 3,
  maxTargetsPerIntent: 5,
  maxEvaluatorItems: 20,
  maxConsecutiveInsufficientLocalBatches: 2,
  maxSkippedExternalRounds: 2,
  maxRepeatedIntentRounds: 2,
  maxDiscoveryFailuresPerIntent: 2,
};

// Build reusable stateless agents once at startup
const [evaluatorAgent, synthesizerAgent] = await Promise.all([
  createAgent({
    model: { model: "gpt-4o-mini", temperature: 0.1 },
    systemInstructions:
      "Judge whether the gathered evidence answers the query. Return JSON matching { isSufficient: boolean, nextIntents: string[] }.",
  }),
  createAgent({
    model: { model: "gpt-4o-mini", temperature: 0.2 },
    systemInstructions:
      "Write a concise, evidence-grounded summary citing the provided sources.",
  }),
]);

export async function runResearch(query: string, signal?: AbortSignal) {
  const queryVec = await generateEmbedding(query);

  const config: AgenticWorkflowConfig<
    RelevantChunk,
    SearchTarget[],
    SearchTarget,
    ScrapedPage,
    ResearchReport
  > = {
    name: "research",
    query,
    budgets,
    signal,
    localKnowledge: {
      fetchBatch: (offset, limit) =>
        fetchRelevantChunks(queryVec, limit, offset, 0.4),
      getId: (chunk) => chunk.id,
      getScore: (chunk) => chunk.similarity,
      formatEvidence: (chunk) => `[${chunk.title ?? "Doc"}] ${chunk.chunkText}`,
    },
    externalDiscovery: {
      discover: (intent, ctx) => searchWeb(intent, ctx.signal),
      extractCandidates: (_intent, payload) => payload,
    },
    targetExecutor: {
      getKey: (target) => target.url,
      executeBatch: async (targets, state, ctx) => {
        const outcomes = await extractManyWithSummarize(
          targets.map((t) => t.url),
          { signal: ctx.signal },
        );
        const byUrl = new Map<string, SummarizeExtraction>();
        for (const outcome of outcomes) {
          if (outcome.ok) byUrl.set(outcome.url, outcome.value);
        }

        let added = false;
        for (const target of targets) {
          const markdown = byUrl.get(target.url)?.content.trim();
          if (markdown) {
            state.appendEvidence(`Source (${target.url}):\n${markdown}`);
            state.externalArtifacts.push({ url: target.url, markdown });
            added = true;
          }
          ctx.emit({ label: target.title, addedEvidence: Boolean(markdown) });
        }
        return added;
      },
    },
    evaluator: {
      evaluate: async (input, ctx) => {
        const { structured } = await evaluatorAgent.complete({
          message: JSON.stringify({
            query: input.query,
            issuedOrExhaustedIntents: input.issuedOrExhaustedIntents,
            evidence: input.evidenceText,
          }),
          signal: ctx.signal,
          json: {
            validate: true,
            schema: EvaluatorVerdictSchema,
            schemaName: "research_evaluator",
            maxRetries: 2,
          },
        });
        if (!structured) {
          throw new Error("Evaluator returned no structured verdict.");
        }
        return structured;
      },
    },
    finalAnswer: {
      synthesize: async (result, ctx) => {
        const { text } = await synthesizerAgent.complete({
          message: JSON.stringify({ query, evidence: result.context }),
          signal: ctx.signal,
        });
        return {
          summary: text,
          sources: result.externalArtifacts.map((a) => a.url),
        };
      },
    },
  };

  const loop = new AgenticWorkflowLoop(config);
  return loop.run();
}
```

::

## Run result (`WorkflowRunResult`)

`loop.run()` always resolves to a structured `WorkflowRunResult<TLocalItem, TExternalArtifact, TReport>` — including when aborted (`stopReason: "aborted"`). Internally, the loop and adapters abort via `context.signal?.throwIfAborted()` or `WorkflowAbortedError`, which `loop.run()` catches to mark state aborted and return cleanly with all evidence collected so far:

| Field               | Type                                                                  | Description                                                      |
| ------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `isSufficient`      | `boolean`                                                             | `true` when `evaluator` judged gathered evidence sufficient.     |
| `source`            | `"local" \| "external" \| "mixed" \| "none"`                          | Origin of accepted evidence.                                     |
| `stopReason`        | `"sufficient" \| "budget_exhausted" \| "no_new_sources" \| "aborted"` | Exact reason the loop terminated.                                |
| `context`           | `string`                                                              | Concatenated accepted evidence blocks passed to final synthesis. |
| `localItems`        | `TLocalItem[]`                                                        | Accepted items returned by `localKnowledge`.                     |
| `externalArtifacts` | `TExternalArtifact[]`                                                 | Raw artifacts pushed by `targetExecutor`.                        |
| `missingIntents`    | `string[]`                                                            | Remaining unanswered intents when `isSufficient` is `false`.     |
| `localSearches`     | `number`                                                              | Number of local batches actually executed.                       |
| `externalRounds`    | `number`                                                              | Number of external discovery rounds executed.                    |
| `criticNotes`       | `string \| undefined`                                                 | Review notes from `critic`, if configured.                       |
| `errors`            | `string[]`                                                            | Recoverable errors collected during discovery or execution.      |
| `report`            | `TReport \| undefined`                                                | Output returned by `finalAnswer.synthesize()`, if configured.    |

## Stream workflow progress over SSE

Connect `onProgress` directly to `runProgressFrames()` inside `workflowStream()` (or `workflowStreamWithRegistry()` for resumable runs) so frontend clients see every stage and target live:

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
:::card
---

icon: i-lucide-sliders
title: Adapters & Budgets
to: /workflow-agents/adapters-and-budgets
---

Detailed reference for all 6 typed adapters, intent fingerprinting, and all 10 termination budget caps.
:::

:::card
---

icon: i-lucide-rotate-ccw
title: Checkpoints & Resume
to: /workflow-agents/checkpoints-and-resume
---

Persist `WorkflowCheckpoint` snapshots via `onCheckpoint`, restore with `resumeFrom`, and handle `WorkflowAbortedError`.
:::

:::card
---

icon: i-lucide-flask-conical
title: Complete Research Workflow
to: /workflow-agents/complete-research-workflow
---

A complete runnable `AgenticWorkflowLoop` wiring local vector search, live extraction, adaptive filtering, LLM schema validation, critic review, and SSE streaming.
:::
::
