import type { ChatCompletionTool } from "openai/resources";
import type {
  ToolExecutionContext,
  ToolHandler,
  ToolStreamPolicy,
} from "../types/ToolExecutionTypes";
import { toolError } from "./execution";
import { throwIfAborted } from "./execution/errors";
import { withToolCache } from "./execution/toolCacher";
import { confirmTool, limitTool, trackTool } from "./toolWrappers";

/** What a tool factory is given when it builds a handler. */
export interface ToolFactoryContext<TMeta = unknown> {
  /** Owner of the conversation the tools serve. */
  userId: string;
  /** Conversation the turn belongs to, when it is persisted. */
  conversationId?: number;
  /** Host-defined fields, taken from the agent config and the turn. */
  meta?: TMeta;
}

/**
 * Predicate deciding whether a single invocation of a tool requires
 * confirmation before execution.
 *
 * Return `true` to invoke the registry's `onConfirm` callback, or `false` to
 * execute without prompting.
 */
export type ToolConfirmationPredicate<TMeta = unknown> = (
  args: Record<string, unknown>,
  ctx: ToolFactoryContext<TMeta>,
  execCtx: ToolExecutionContext,
) => boolean | Promise<boolean>;

/**
 * Tool-scoped confirmation callback attached directly to a {@link ToolSpec},
 * {@link CommonToolEntry}, or {@link McpToolPolicy}.
 *
 * Return `true` to allow execution, or `false` to deny it (`USER_DENIED`).
 */
export type ToolSpecConfirmFn<TMeta = unknown> = (
  args: Record<string, unknown>,
  ctx: ToolFactoryContext<TMeta>,
  execCtx: ToolExecutionContext,
) => boolean | Promise<boolean>;

/**
 * Shared confirmation callback invoked for any tool whose
 * `requireConfirmation` gate triggers and that does not define its own
 * per-tool {@link ToolSpec.onConfirm}.
 *
 * Return `true` to allow execution, or `false` to deny it (`USER_DENIED`).
 */
export type ToolConfirmationFn<TMeta = unknown> = (
  toolName: string,
  args: Record<string, unknown>,
  ctx: ToolFactoryContext<TMeta>,
  execCtx: ToolExecutionContext,
) => boolean | Promise<boolean>;

/** Optional per-request hooks passed to {@link buildToolRegistry}. */
export interface ToolRegistryOptions<TMeta = unknown> {
  /**
   * Shared confirmation callback used for tools with `requireConfirmation`
   * enabled that do not specify their own per-tool `spec.onConfirm`. If
   * confirmation is required and neither callback is supplied, the call fails
   * closed with `CONFIRMATION_REQUIRED` and the handler never runs.
   */
  onConfirm?: ToolConfirmationFn<TMeta>;
  /**
   * Optional shared set used to record executed tool names across multiple
   * registries belonging to the same turn (e.g. base tools + dynamic skill tools).
   */
  usedTools?: Set<string>;
}

/**
 * One tool the agent can offer the model.
 *
 * A spec describes the tool once; `make` builds a fresh handler per request, so
 * a handler can capture the user, the conversation or a connection.
 *
 * @example
 * ```ts
 * const weather: ToolSpec = {
 *   name: "get_weather",
 *   definitions: {
 *     type: "function",
 *     function: {
 *       name: "get_weather",
 *       description: "Current weather for a city",
 *       parameters: { type: "object", properties: { city: { type: "string" } } },
 *     },
 *   },
 *   make: () => async ({ city }) => fetchWeather(String(city)),
 *   cache: { ttl: 600 },
 * };
 * ```
 */
export interface ToolSpec<TMeta = unknown> {
  /** Tool name, used in the cache key and in `toolsUsed`. */
  name: string;
  /** Builds the handler for one request. */
  make: (ctx: ToolFactoryContext<TMeta>) => ToolHandler;
  /** OpenAI function definition offered to the model. */
  definitions: ChatCompletionTool;
  /** Serve repeated identical calls from the cache. */
  cache?: {
    /** Cache lifetime in seconds. */
    ttl: number;
    /** Scope the key per user instead of globally. */
    scoped?: boolean;
    /** Drop arguments that should not affect the cache key. */
    normalizeArgs?: (a: Record<string, unknown>) => Record<string, unknown>;
  };
  /** Call cap per request, surfaced as `callTotal` in progress events. */
  maxCalls?: number;
  /** Concurrent calls allowed for this tool. */
  concurrency?: number;
  /** How much of the payload reaches the SSE stream. */
  stream?: ToolStreamPolicy;
  /**
   * Control whether calls to this tool require approval before running.
   *
   * - `true`: every call invokes `spec.onConfirm` (if defined) or the
   *   registry/agent `onConfirm` callback.
   * - predicate `(args, ctx, execCtx) => boolean | Promise<boolean>`: dynamic
   *   check per call; returning `true` invokes confirmation, while `false` runs
   *   immediately without prompting.
   * - `false`: explicitly disables confirmation even if `spec.onConfirm` is
   *   set.
   *
   * Fails closed (`CONFIRMATION_REQUIRED`) if confirmation is required and
   * neither `spec.onConfirm` nor a registry/agent `onConfirm` callback was
   * supplied.
   */
  requireConfirmation?: boolean | ToolConfirmationPredicate<TMeta>;
  /**
   * Tool-specific confirmation callback for this tool alone.
   *
   * Setting `onConfirm` activates confirmation for this tool automatically
   * (unless `requireConfirmation: false`), and takes precedence over any
   * agent- or turn-level `onConfirm`. Combine with a `requireConfirmation`
   * predicate to prompt only on matching calls.
   */
  onConfirm?: ToolSpecConfirmFn<TMeta>;
  /**
   * Optional cap on serialized model-facing tool result size, in estimated tokens.
   * Applied after `serializeForModel` / JSON serialization, head+tail truncated
   * with a marker. Omit for no limit.
   *
   * MCP policies inherit this automatically via `McpToolPolicy`.
   */
  maxResultTokens?: number;
}

/**
 * Validate a per-tool serialized result cap.
 *
 * @param name - Tool name reported in the error message.
 * @param maxResultTokens - Configured cap in estimated tokens.
 * @throws RangeError If the cap is not a positive safe integer.
 */
export function validateMaxResultTokens(
  name: string,
  maxResultTokens: number,
): void {
  if (!Number.isSafeInteger(maxResultTokens) || maxResultTokens <= 0) {
    throw new RangeError(
      `Tool "${name}" maxResultTokens must be a positive safe integer.`,
    );
  }
}

/** The resolved tools for one request. */
export interface ToolRegistry {
  /** Handlers keyed by tool name. */
  handlers: Readonly<Record<string, ToolHandler>>;
  /** Definitions keyed by tool name. */
  definitions: Readonly<Record<string, ChatCompletionTool>>;
  /** Per-tool stream policy, for the tools that declared one. */
  toolStreaming: Readonly<Record<string, ToolStreamPolicy>>;
  /** Per-tool concurrency limits. */
  toolConcurrency: Readonly<Record<string, number>>;
  /** Per-tool serialized result caps. */
  toolMaxResultTokens: Readonly<Record<string, number>>;
  /** Tool names the model actually called, filled in during the turn. */
  usedTools: ReadonlySet<string>;
}

/**
 * Build the per-request registry from the agent's tool specs.
 *
 * Applies the call cap, the cache, the confirmation gate, and usage tracking in
 * that order, so the cache sees the capped handler, confirmation runs before
 * consuming the cap or reading cached results (while still short-circuiting
 * exhausted uncached caps without prompting), and the tracker sees everything.
 *
 * @param ctx - The user, conversation and host metadata.
 * @param specs - The tools to build.
 * @param options - Optional per-request hooks such as `onConfirm`.
 * @returns Handlers, definitions and policies, all keyed by tool name.
 */
export function buildToolRegistry<TMeta = unknown>(
  ctx: ToolFactoryContext<TMeta>,
  specs: readonly ToolSpec<TMeta>[],
  options?: ToolRegistryOptions<TMeta>,
): ToolRegistry {
  const usedTools = options?.usedTools ?? new Set<string>();
  const counts = new Map<string, number>();
  const handlers: Record<string, ToolHandler> = {};
  const definitions: Record<string, ChatCompletionTool> = {};
  const toolStreaming: Record<string, ToolStreamPolicy> = {};
  const toolConcurrency: Record<string, number> = {};
  const onConfirm = options?.onConfirm;
  const toolMaxResultTokens: Record<string, number> = {};

  for (const spec of specs) {
    let handler = spec.make(ctx);

    if (spec.maxCalls !== undefined)
      handler = limitTool(spec.name, spec.maxCalls, handler, counts);
    if (spec.cache)
      handler = withToolCache(
        spec.name,
        handler,
        spec.cache.ttl,
        spec.cache.scoped ? ctx.userId : "global",
        spec.cache.normalizeArgs,
      );

    const shouldGate =
      spec.requireConfirmation !== false &&
      (Boolean(spec.requireConfirmation) || spec.onConfirm !== undefined);

    if (shouldGate) {
      const inner = handler;
      const requireConfirmation = spec.requireConfirmation;
      const specOnConfirm = spec.onConfirm;

      const gated: ToolHandler = specOnConfirm
        ? confirmTool(spec.name, inner, (args, execCtx) =>
            specOnConfirm(args, ctx, execCtx),
          )
        : onConfirm
          ? confirmTool(spec.name, inner, (args, execCtx) =>
              onConfirm(spec.name, args, ctx, execCtx),
            )
          : (_args, execCtx) => {
              throwIfAborted(execCtx.signal);
              return toolError(
                "CONFIRMATION_REQUIRED",
                `Tool ${spec.name} requires confirmation, but no onConfirm handler is configured.`,
              );
            };

      handler = async (args, execCtx) => {
        if (
          !spec.cache &&
          spec.maxCalls !== undefined &&
          (counts.get(spec.name) ?? 0) >= spec.maxCalls
        ) {
          return await inner(args, execCtx);
        }
        if (typeof requireConfirmation === "function") {
          throwIfAborted(execCtx.signal);
          const needsConfirm = await requireConfirmation(args, ctx, execCtx);
          throwIfAborted(execCtx.signal);
          if (!needsConfirm) return await inner(args, execCtx);
        }
        return await gated(args, execCtx);
      };
    }
    handlers[spec.name] = trackTool(spec.name, handler, usedTools);
    definitions[spec.name] = spec.definitions;

    if (spec.maxResultTokens !== undefined) {
      validateMaxResultTokens(spec.name, spec.maxResultTokens);
      toolMaxResultTokens[spec.name] = spec.maxResultTokens;
    }

    if (spec.stream || spec.maxCalls !== undefined) {
      toolStreaming[spec.name] = {
        ...spec.stream,
        ...(spec.maxCalls !== undefined && { maxCalls: spec.maxCalls }),
      };
    }
    if (spec.concurrency !== undefined)
      toolConcurrency[spec.name] = spec.concurrency;
  }
  return {
    handlers,
    definitions,
    toolStreaming,
    toolConcurrency,
    toolMaxResultTokens,
    usedTools,
  };
}
