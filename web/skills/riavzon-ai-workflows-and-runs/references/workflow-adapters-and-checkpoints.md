# AgenticWorkflowLoop: Adapters, Budgets, State & Checkpoints

## Complete `AgenticWorkflowConfig` Wiring

`AgenticWorkflowLoop` is parameterized over five domain types:
`<TLocalItem, TDiscoveryPayload, TTarget, TExternalArtifact, TReport = undefined>`.

Only `targetExecutor` and `evaluator` are required; `localKnowledge`, `externalDiscovery`, `critic`, and `finalAnswer` are optional.

```ts
import {
  AgenticWorkflowLoop,
  checkpoint,
  parseCheckpoint,
  type AgenticWorkflowConfig,
  type WorkflowBudgets,
  type WorkflowCheckpoint,
  type WorkflowStage,
} from "@riavzon/ai";

const STAGES: readonly WorkflowStage[] = [
  "seeds",
  "local",
  "external",
  "critic",
  "final",
];

const budgets: WorkflowBudgets = {
  maxLocalRounds: 4,
  localBatchSize: 10,
  maxExternalRounds: 3,
  maxIntentsPerRound: 3,
  maxTargetsPerIntent: 4,
  maxEvaluatorItems: 24,
  maxConsecutiveInsufficientLocalBatches: 2,
  maxSkippedExternalRounds: 2,
  maxRepeatedIntentRounds: 1,
  maxDiscoveryFailuresPerIntent: 2,
};

const restored = parseCheckpoint<WorkflowCheckpoint, WorkflowStage>(
  await ctx.loadCheckpoint(),
  { version: 1, phases: STAGES },
);

const config: AgenticWorkflowConfig<
  RelevantChunk,
  SearchPayload,
  FetchTarget,
  ExtractedArtifact,
  FinalReport
> = {
  name: "market-research",
  query: "Compare enterprise pricing for Acme and Globex.",
  budgets,
  seedTargets: initialTargets,
  localKnowledge: localKnowledgeAdapter, // optional — defined in section 1 below
  externalDiscovery: externalDiscoveryAdapter, // optional — defined in section 2 below
  targetExecutor: targetExecutorAdapter, // required — defined in section 3 below
  evaluator: evaluatorAdapter, // required — defined in section 4 below
  critic: criticAdapter, // optional — defined in section 5 below
  finalAnswer: finalAnswerAdapter, // optional — defined in section 6 below
  signal: ctx.leaseSignal,
  onProgress: (ev) => ctx.emitProgress(ev),
  onCheckpoint: (snapshot) =>
    ctx.saveCheckpoint(
      checkpoint({
        phase: snapshot.completedStages.at(-1) ?? "seeds",
        state: snapshot,
        roundsDone: snapshot.externalRounds,
      }),
    ),
  resumeFrom: restored?.state,
};

const loop = new AgenticWorkflowLoop(config);
const result = await loop.run();
```

## The Six Adapter Contracts

### 1. `LocalKnowledgeAdapter<TLocalItem>` (optional)

Pages already-indexed data before hitting external sources. Omit or set `skipLocal: true` for external-only workflows.

```ts
import {
  fetchRelevantChunks,
  type LocalKnowledgeAdapter,
  type RelevantChunk,
} from "@riavzon/ai";

const localKnowledge: LocalKnowledgeAdapter<RelevantChunk> = {
  fetchBatch: (offset, limit, _state, _ctx) =>
    fetchRelevantChunks(queryVector, limit, offset, 0.3, userId),
  getId: (chunk) => chunk.id,
  getScore: (chunk) => chunk.similarity,
  formatEvidence: (chunk) =>
    `[doc:${String(chunk.documentId)}] ${chunk.chunkText}`,
};
```

### 2. `ExternalDiscoveryAdapter<TDiscoveryPayload, TTarget>` (optional)

Converts evaluator `nextIntents` into candidate targets. Executed in parallel across all intents in a round.

```ts
const externalDiscovery: ExternalDiscoveryAdapter<SearchPayload, FetchTarget> =
  {
    discover: async (intent, ctx) => {
      ctx.emit({ label: `Searching: ${intent}`, intent, addedEvidence: false });
      return searchWeb(intent, ctx.signal);
    },
    extractPassiveEvidence: (_intent, payload) => payload.snippets,
    extractCandidates: (_intent, payload) =>
      payload.urls.map((url) => ({ url })),
  };
```

### 3. `TargetExecutorAdapter<TTarget, TExternalArtifact>` (required)

Executes deduplicated targets with `extractManyWithSummarize()`, chunks and deduplicates content with `prepareScrape()` and `filterAdaptiveChunks()`, and appends accepted evidence to `state.appendEvidence()` and raw outputs to `state.externalArtifacts`.

```ts
import {
  extractManyWithSummarize,
  filterAdaptiveChunks,
  prepareScrape,
  type SummarizeExtraction,
  type TargetExecutorAdapter,
} from "@riavzon/ai";

const accumulatedMatchingVectors: number[][] = [];

const targetExecutor: TargetExecutorAdapter<FetchTarget, ExtractedArtifact> = {
  getKey: (target) => target.url,
  isBlocked: (target) =>
    target.url.endsWith(".zip")
      ? { blocked: true, reason: "binary archive" }
      : { blocked: false },
  executeBatch: async (targets, state, ctx) => {
    const outcomes = await extractManyWithSummarize(
      targets.map((t) => t.url),
      { signal: ctx.signal },
    );
    const extractedByUrl = new Map<string, SummarizeExtraction>();
    for (const outcome of outcomes) {
      if (outcome.ok) extractedByUrl.set(outcome.url, outcome.value);
    }

    let addedAny = false;
    for (const target of targets) {
      if (ctx.signal?.aborted) break;
      const page = extractedByUrl.get(target.url);
      const markdown = page?.content.trim();
      if (!page || !markdown) {
        ctx.emit({ label: target.url, addedEvidence: false });
        continue;
      }

      const prepared = await prepareScrape(
        page.title || target.url,
        markdown,
        { url: target.url },
        { maxTokens: 900, overlapTokens: 100 },
      );
      const filtered = await filterAdaptiveChunks(
        queryVector,
        prepared.chunks,
        accumulatedMatchingVectors,
        {
          candidateLimit: 6,
          minCoverage: 0.45,
          duplicateThreshold: 0.88,
          embeddingConcurrency: 6,
        },
      );

      if (filtered.acceptedChunks.length > 0) {
        accumulatedMatchingVectors.push(...filtered.newMatchingVectors);
        const evidence = filtered.acceptedChunks
          .map((c) => c.chunkText)
          .join("\n\n");
        state.appendEvidence(`[${page.title || target.url}]\n${evidence}`);
        state.externalArtifacts.push({
          url: target.url,
          title: page.title || target.url,
          acceptedChunks: filtered.acceptedChunks.length,
        });
        addedAny = true;
      }

      ctx.emit({
        label: target.url,
        addedEvidence: filtered.acceptedChunks.length > 0,
      });
    }
    return addedAny;
  },
};
```

### 4. `EvaluatorAdapter` (required)

Judges accumulated evidence between rounds and emits new search intents when incomplete. Build a reusable stateless `createAgent()` instance and use `agent.complete({ json: { validate: true, schema } })` instead of calling `chat.completions.create()` and `llmSchemaParser()` manually.

```ts
import { createAgent, type EvaluatorAdapter } from "@riavzon/ai";
import { z } from "zod";

const VerdictSchema = z.object({
  isSufficient: z.boolean(),
  nextIntents: z.array(z.string()),
});

// Build once and reuse across runs
const evaluatorAgent = await createAgent({
  model: { model: "gpt-4.1-mini", temperature: 0.1 },
  systemInstructions:
    "Judge whether the gathered evidence answers the query. " +
    "Return JSON matching { isSufficient: boolean, nextIntents: string[] }. " +
    "Never repeat intents listed in issuedOrExhaustedIntents.",
});

const evaluator: EvaluatorAdapter = {
  evaluate: async ({ query, evidenceText, issuedOrExhaustedIntents }, ctx) => {
    const { structured } = await evaluatorAgent.complete({
      message: JSON.stringify({
        query,
        evidenceText,
        issuedOrExhaustedIntents,
      }),
      signal: ctx.signal,
      json: {
        validate: true,
        schema: VerdictSchema,
        schemaName: "research_evaluator",
        maxRetries: 2,
      },
    });
    if (!structured) {
      throw new Error("Evaluator returned no structured verdict.");
    }
    return structured;
  },
  transformIntent: (intent) => intent.trim(),
};
```

### 5. `CriticAdapter<TLocalItem, TExternalArtifact>` (optional)

Reviews gathered evidence before synthesis. Returning `{ approved: false, followUpIntents: [...] }` triggers at most one bounded refinement pass.

```ts
import { createAgent, type CriticAdapter } from "@riavzon/ai";
import { z } from "zod";

const CriticVerdictSchema = z.object({
  approved: z.boolean(),
  notes: z.string().optional(),
  followUpIntents: z.array(z.string()).optional(),
});

const criticAgent = await createAgent({
  model: { model: "gpt-4.1-mini", temperature: 0.1 },
  systemInstructions:
    "Audit the collected evidence for gaps or unsupported claims. " +
    "Return JSON matching { approved: boolean, notes?: string, followUpIntents?: string[] }.",
});

const critic: CriticAdapter<RelevantChunk, ExtractedArtifact> = {
  review: async (state, ctx) => {
    const { structured } = await criticAgent.complete({
      message: JSON.stringify({
        evidenceCount: state.evidenceSet.length,
        evidence: state.evidenceSet.join("\n\n---\n\n"),
      }),
      signal: ctx.signal,
      json: {
        validate: true,
        schema: CriticVerdictSchema,
        schemaName: "research_critic",
        maxRetries: 2,
      },
    });
    if (!structured) {
      throw new Error("Critic returned no structured verdict.");
    }
    return structured;
  },
};
```

### 6. `FinalAnswerAdapter<TLocalItem, TExternalArtifact, TReport>` (optional)

Synthesizes the final structured or Markdown `report` placed on `WorkflowRunResult.report`.

```ts
import { createAgent, type FinalAnswerAdapter } from "@riavzon/ai";
import { z } from "zod";

const FinalReportSchema = z.object({
  summary: z.string(),
  sources: z.array(z.string()),
});
type FinalReport = z.infer<typeof FinalReportSchema>;

const reportAgent = await createAgent({
  model: { model: "gpt-4.1-mini", temperature: 0.1 },
  systemInstructions:
    "Synthesize an evidence-grounded report as JSON matching { summary: string, sources: string[] }.",
});

const finalAnswer: FinalAnswerAdapter<
  RelevantChunk,
  ExtractedArtifact,
  FinalReport
> = {
  synthesize: async (runResult, ctx) => {
    const { structured } = await reportAgent.complete({
      message: JSON.stringify({
        evidence: runResult.context,
        criticNotes: runResult.criticNotes,
        sources: runResult.externalArtifacts.map((a) => a.url),
      }),
      signal: ctx.signal,
      json: {
        validate: true,
        schema: FinalReportSchema,
        schemaName: "research_final_report",
        maxRetries: 2,
      },
    });
    if (!structured) {
      throw new Error("Final answer agent returned no structured report.");
    }
    return structured;
  },
};
```

## Checkpoints & Resuming After Crash

The loop invokes `onCheckpoint(checkpoint: WorkflowCheckpoint)` at durable stage boundaries. `WorkflowCheckpoint` records:

```ts
interface WorkflowCheckpoint {
  completedStages: WorkflowStage[]; // "seeds" | "local" | "external" | "critic" | "final"
  localSearches: number;
  externalRounds: number;
  state: unknown; // opaque workflow-defined snapshot
}
```

When resuming via `runWorkflow({ ..., resumeRunId: row.id })`:

1. Call `const raw = await ctx.loadCheckpoint();` and validate the envelope with `parseCheckpoint<WorkflowCheckpoint, WorkflowStage>(raw, { version: 1, phases: ["seeds", "local", "external", "critic", "final"] })`.
2. Pass `resumeFrom: parsed?.state` into `AgenticWorkflowConfig`.
3. In `onCheckpoint`, wrap the `WorkflowCheckpoint` in `checkpoint({ phase: snapshot.completedStages.at(-1) ?? "seeds", state: snapshot, roundsDone: snapshot.externalRounds })` before calling `ctx.saveCheckpoint(...)`.
4. Return `{ data, stopReason, source, isSufficient, missingIntents, meta }` from `runWorkflow`'s `execute` callback.
