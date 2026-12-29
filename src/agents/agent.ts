import type { z } from "zod";
import { generateMatchingEmbedding } from "../rag/embedding";
import { parseFiles } from "../chat/attachments";
import { resolveConversation } from "../chat/conversation";
import { TraceCollector } from "../chat/traceCollector";
import { EMPTY_COMPACTION_STATE } from "../chat/compactChat";
import type { CompactionState, HistoryMessage } from "../types/Compaction";
import { claimRun, startLeaseHeartbeat } from "../models/runLease";
import { createRun } from "../models/runs";
import { saveUserMessage } from "../models/saveMessages";
import { registerRun, publish } from "../runs/runRegistry";
import type { RunHandle } from "../runs/types";
import type { AgentEvent, ToolLoopOptions } from "../types/ToolExecutionTypes";
import { validateToolLoopContext } from "../tools/execution/turnContext/validateToolLoopContext";
import {
  bindTurnSkills,
  createSkillToolset,
  type BoundTurnSkills,
} from "../skills";
import {
  LOAD_SKILL_TOOL,
  RUN_SKILL_SCRIPT_TOOL,
} from "../skills/tools/definitions";
import { cachedTurn } from "./cachedTurn";
import {
  assertAttachmentLimits,
  prepareAttachmentInputs,
  resolveAttachmentOptions,
} from "./attachments";
import { buildUserContent } from "../chat/messageContent";
import { buildFinisher } from "./finish";
import { runJsonTurn } from "./jsonTurn";
import { buildHistoryMessages } from "./prompt";
import { composeMessages } from "./composeMessages";
import { runStreamTurn } from "./streamTurn";
import { assembleTools, bindTools } from "./tools";
import {
  combineSignals,
  logger,
  resolveClient,
  turnModel,
  userContext,
} from "./utils";
import type {
  Agent,
  AgentConfig,
  ChatStream,
  ChatTurnResult,
  JsonChatInput,
  JsonOptions,
} from "./types";

const DEFAULT_CHAT_TEMPERATURE = 0.4;
const DEFAULT_CHAT_MAX_TOKENS = 8_192;
const DEFAULT_TOOL_TEMPERATURE = 0.1;
const DEFAULT_TOOL_MAX_TOKENS = 4_096;
type Output<S extends z.ZodType> = z.output<S>;

/** @internal */
export async function buildAgent<TMeta = unknown>(
  config: AgentConfig<TMeta>,
): Promise<Agent<TMeta>> {
  const log = logger();
  const persistsConversation =
    config.conversation !== undefined && config.conversation.persist !== false;

  if (config.runs && !persistsConversation) {
    throw new Error(
      "AgentConfig: `runs` requires `conversation` with `persist: true`.",
    );
  }
  if (config.compaction && !persistsConversation) {
    throw new Error(
      "AgentConfig: `compaction` requires `conversation` with `persist: true`.",
    );
  }
  if (config.model.tools?.context !== undefined) {
    validateToolLoopContext(
      config.model.tools.context,
      config.model.maxTokens ?? DEFAULT_CHAT_MAX_TOKENS,
    );
  }

  const tools = await assembleTools(config.tools);
  const globalToolNames = new Set(tools.specs.map((spec) => spec.name));
  let skillToolset: Agent<TMeta>["skills"];
  if (config.skills !== undefined) {
    try {
      skillToolset = await createSkillToolset(config.skills, globalToolNames);
    } catch (err) {
      await tools.mcp?.close();
      throw err;
    }
  }
  const client = resolveClient(config.model.request);
  let closed = false;

  async function chat<S extends z.ZodType = z.ZodNever>(
    input: JsonChatInput<TMeta, S>,
  ): Promise<ChatStream<Output<S>>> {
    if (closed) throw new Error("Agent is closed and cannot start new turns.");
    if (persistsConversation && input.userId === undefined) {
      throw new Error(
        "ChatInput: `userId` is required when `conversation` is enabled.",
      );
    }

    const model = turnModel(config.model, input.model);
    const meta = { ...config.meta, ...input.meta } as TMeta;

    const attachmentOptions = resolveAttachmentOptions(config.attachments);
    const attachmentInputs = prepareAttachmentInputs(
      input.files,
      attachmentOptions,
      log,
    );
    assertAttachmentLimits(attachmentInputs, attachmentOptions);

    const attachmentParts = await parseFiles(attachmentInputs, {
      documents: {
        maxFiles: attachmentOptions.documents.maxFiles,
        ...(attachmentOptions.documents.maxBytes === undefined
          ? {}
          : { maxBytes: attachmentOptions.documents.maxBytes }),
        ...(attachmentOptions.documents.mimeTypes === undefined
          ? {}
          : { mimeTypes: attachmentOptions.documents.mimeTypes }),
        ...(attachmentOptions.documents.maxPdfPages === undefined
          ? {}
          : { maxPdfPages: attachmentOptions.documents.maxPdfPages }),
      },
      images: {
        ...(attachmentOptions.images.maxBytes === undefined
          ? {}
          : { maxBytes: attachmentOptions.images.maxBytes }),
        ...(attachmentOptions.images.allowedMimes === undefined
          ? {}
          : { allowedMimes: attachmentOptions.images.allowedMimes }),
        ...(attachmentOptions.images.fetchRemoteUrls === undefined
          ? {}
          : { fetchRemoteUrls: attachmentOptions.images.fetchRemoteUrls }),
        ...(attachmentOptions.images.fetchTimeoutMs === undefined
          ? {}
          : { fetchTimeoutMs: attachmentOptions.images.fetchTimeoutMs }),
        ...(attachmentOptions.images.concurrency === undefined
          ? {}
          : { concurrency: attachmentOptions.images.concurrency }),
      },
      audio: {
        ...(attachmentOptions.audio.maxBytes === undefined
          ? {}
          : { maxBytes: attachmentOptions.audio.maxBytes }),
        ...(attachmentOptions.audio.allowedMimes === undefined
          ? {}
          : { allowedMimes: attachmentOptions.audio.allowedMimes }),
        ...(attachmentOptions.audio.fetchRemoteUrls === undefined
          ? {}
          : { fetchRemoteUrls: attachmentOptions.audio.fetchRemoteUrls }),
        ...(attachmentOptions.audio.fetchTimeoutMs === undefined
          ? {}
          : { fetchTimeoutMs: attachmentOptions.audio.fetchTimeoutMs }),
        ...(attachmentOptions.audio.concurrency === undefined
          ? {}
          : { concurrency: attachmentOptions.audio.concurrency }),
      },
      imageDetail: attachmentOptions.images.imageDetail,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });

    const userContent = buildUserContent(attachmentParts, input.message);
    const storedParts = attachmentParts.length > 0 ? attachmentParts : null;
    const hasFiles = attachmentInputs.length > 0;

    const resolved =
      persistsConversation && input.userId !== undefined
        ? await resolveConversation(
            input.userId,
            input.conversationId,
            input.message,
          )
        : undefined;

    if (resolved !== undefined && !resolved.ok)
      throw new Error(resolved.reason);

    const conversationId = resolved?.ok === true ? resolved.id : undefined;
    const history: readonly HistoryMessage[] =
      resolved?.ok === true ? resolved.history : (input.history ?? []);

    const state: CompactionState =
      resolved?.ok === true ? resolved.compaction : EMPTY_COMPACTION_STATE;

    const run: RunHandle | undefined = config.runs
      ? registerRun({
          id: input.runId ?? crypto.randomUUID(),
          kind: config.runs.kind ?? "chat",
          conversationId,
          status: "running",
          startedAt: Date.now(),
        })
      : undefined;

    const embedding =
      conversationId !== undefined
        ? await generateMatchingEmbedding(input.message)
        : undefined;

    const semanticCacheOptions =
      config.semanticCache === undefined
        ? undefined
        : skillToolset === undefined
          ? config.semanticCache
          : {
              ...config.semanticCache,
              poisonTools: Array.from(
                new Set([
                  ...(config.semanticCache.poisonTools ?? []),
                  RUN_SKILL_SCRIPT_TOOL,
                ]),
              ),
            };

    const cacheHit = await cachedTurn<Output<S>>({
      options: semanticCacheOptions,
      conversationId,
      userId: input.userId,
      hasFiles,
      skipCache: input.skills !== undefined,
      message: input.message,
      embedding,
      log,
      run,
      runName: config.runs?.name,
    });
    if (cacheHit !== null) return cacheHit;

    if (conversationId !== undefined && embedding !== undefined) {
      await saveUserMessage(
        conversationId,
        input.message,
        embedding,
        storedParts,
      );
    }

    const trace = new TraceCollector<Record<string, unknown>>(
      config.trace ?? [],
    );

    let effectiveThroughMessageId: number | null = state.throughMessageId;
    const historyMessages = await buildHistoryMessages({
      history: [...history],
      state,
      compaction: config.compaction,
      conversationId,
      client,
      model,
      onWatermark: (id) => {
        effectiveThroughMessageId = id;
      },
    });

    const onConfirm = input.onConfirm ?? config.tools?.onConfirm;
    const sharedUsedTools = new Set<string>();
    const toolCtx = {
      userId: input.userId ?? "anonymous",
      conversationId,
      meta,
    };
    const registryOptions = {
      ...(onConfirm === undefined ? {} : { onConfirm }),
      usedTools: sharedUsedTools,
    };
    const registry = bindTools(tools.specs, toolCtx, registryOptions);

    let boundSkills: BoundTurnSkills | undefined;
    if (
      skillToolset !== undefined ||
      (input.skills?.extra !== undefined && input.skills.extra.length > 0)
    ) {
      boundSkills = await bindTurnSkills({
        configuredSpecs: skillToolset?.specs ?? [],
        options: config.skills ?? {},
        turnInput: input.skills,
        history,
        throughMessageId: effectiveThroughMessageId,
        baseRegistry: registry,
        globalToolNames,
        ctx: toolCtx,
        sharedUsedTools,
        registryOptions: onConfirm === undefined ? undefined : { onConfirm },
      });
    }

    const messages = composeMessages({
      systemInstructions: config.systemInstructions,
      userContext: userContext(input.user),
      ...(boundSkills === undefined || boundSkills.promptBlock.length === 0
        ? {}
        : { skillsContext: boundSkills.promptBlock }),
      history: historyMessages,
      message: userContent,
    });

    const json = input.json as JsonOptions | undefined;
    const schema = json?.validate === true ? json.schema : undefined;
    const signal = combineSignals(input.signal, run?.controller.signal);

    // A plain JSON ask is just `response_format` on a normal streamed turn; only
    // a validated one leaves the streaming path.
    if (json !== undefined && schema === undefined) {
      model.body = { ...model.body, response_format: { type: "json_object" } };
    }

    const initialTools = boundSkills?.getRoundTools();

    const loopOptions: ToolLoopOptions = {
      client,
      model: model.model,
      messages,
      availableTools: initialTools?.availableTools ?? tools.definitions,
      ...(boundSkills === undefined
        ? {}
        : { resolveRoundTools: boundSkills.getRoundTools }),
      tools: {
        temperature: model.tools?.temperature ?? DEFAULT_TOOL_TEMPERATURE,
        maxTokens: model.tools?.maxTokens ?? DEFAULT_TOOL_MAX_TOKENS,
        ...(model.tools?.maxRounds === undefined
          ? {}
          : { maxRounds: model.tools.maxRounds }),
        ...(model.tools?.maxCalls === undefined
          ? {}
          : { maxCalls: model.tools.maxCalls }),
        ...(model.tools?.preserveReasoning === undefined
          ? {}
          : { preserveReasoning: model.tools.preserveReasoning }),
        ...(model.tools?.context === undefined
          ? {}
          : {
              context:
                boundSkills === undefined
                  ? model.tools.context
                  : {
                      ...model.tools.context,
                      protectedToolNames: Array.from(
                        new Set([
                          ...(model.tools.context.protectedToolNames ?? []),
                          LOAD_SKILL_TOOL,
                        ]),
                      ),
                    },
            }),
        ...(model.tools?.media === undefined
          ? {}
          : { media: model.tools.media }),
      },
      chat: {
        temperature: model.temperature ?? DEFAULT_CHAT_TEMPERATURE,
        maxTokens: model.maxTokens ?? DEFAULT_CHAT_MAX_TOKENS,
      },
      handlers: initialTools?.handlers ?? registry.handlers,
      toolConcurrency:
        initialTools?.toolConcurrency ?? registry.toolConcurrency,
      toolStreaming: initialTools?.toolStreaming ?? registry.toolStreaming,
      toolMaxResultTokens:
        initialTools?.toolMaxResultTokens ?? registry.toolMaxResultTokens,
      ...(signal === undefined ? {} : { signal }),
      ...(model.thinkingEffort === undefined
        ? {}
        : { thinkingEffort: model.thinkingEffort }),
      ...(model.body === undefined ? {} : { body: model.body }),
      ...(run === undefined
        ? {}
        : {
            emit: (event: AgentEvent) => {
              publish(run, event);
            },
          }),
      onToolResult: trace.addStep,
    };

    const finish = buildFinisher<Output<S>>({
      run,
      conversationId,
      registry,
      trace,
    });

    let stopHeartbeat: (() => void) | undefined;
    if (run !== undefined && conversationId !== undefined) {
      await createRun({
        id: run.id,
        kind: run.kind,
        query: input.message,
        userId: input.userId ?? null,
        conversationId,
        ...(config.runs?.name === undefined
          ? {}
          : { input: { name: config.runs.name } }),
      });
      await claimRun(run.id);
      stopHeartbeat = startLeaseHeartbeat(
        run.id,
        () => {
          run.controller.abort();
        },
        log,
      );
    }

    if (json !== undefined && schema !== undefined) {
      return runJsonTurn<Output<S>>({
        loopOptions,
        client,
        chat: loopOptions.chat,
        model: model.model,
        messages,
        json: { ...json, schema },
        trace,
        finish,
        conversationId,
        stopHeartbeat,
      });
    }

    return runStreamTurn<Output<S>>({
      loopOptions,
      trace,
      finish,
      conversationId,
      stopHeartbeat,
      eager: run !== undefined,
    });
  }

  async function complete<S extends z.ZodType = z.ZodNever>(
    input: JsonChatInput<TMeta, S>,
  ): Promise<ChatTurnResult<Output<S>>> {
    const stream = await chat(input);
    for await (const frame of stream.frames) {
      // Draining is what makes a non-run turn execute.
      if (frame.type === "done") break;
    }
    return stream.done;
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    await tools.mcp?.close();
  }

  return {
    chat,
    complete,
    close,
    ...(tools.mcp === undefined ? {} : { mcp: tools.mcp }),
    ...(skillToolset === undefined ? {} : { skills: skillToolset }),
    config: Object.freeze({ ...config }),
  };
}
