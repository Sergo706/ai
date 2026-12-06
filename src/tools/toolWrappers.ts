import type {
  ToolExecutionContext,
  ToolHandler,
} from "../types/ToolExecutionTypes";
import { toolError } from "./execution";
import { throwIfAborted } from "./execution/errors";

/**
 * Cap how many times one tool may be called in a request.
 *
 * Past the cap the handler does not run; the model gets a `TOOL_LIMIT_REACHED`
 * error telling it to answer with what it already has.
 *
 * @param name - Tool name, also the counting key.
 * @param max - Calls allowed per request.
 * @param handler - The handler to wrap.
 * @param toolCounts - Shared counter map for the request.
 * @returns A handler that refuses calls past the cap.
 */
export const limitTool =
  (
    name: string,
    max: number,
    handler: ToolHandler,
    toolCounts: Map<string, number>,
  ): ToolHandler =>
  async (args, context) => {
    const used = toolCounts.get(name) ?? 0;
    if (used >= max) {
      return toolError(
        "TOOL_LIMIT_REACHED",
        `${name} has been called ${String(max)} times already. Do not call it again — synthesize the final answer from the results you already have.`,
      );
    }
    toolCounts.set(name, used + 1);
    return await handler(args, context);
  };

/**
 * Record that a tool ran, so the turn can report `toolsUsed`.
 *
 * @param name - Tool name to record.
 * @param handler - The handler to wrap.
 * @param usedTools - Set shared by the request.
 * @returns A handler that marks the tool as used before it runs.
 */
export const trackTool = (
  name: string,
  handler: ToolHandler,
  usedTools: Set<string>,
): ToolHandler => {
  return async (
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ) => {
    usedTools.add(name);
    return await handler(args, context);
  };
};

/**
 * Handler-level approval callback passed to {@link confirmTool}.
 *
 * Return `true` to allow the wrapped handler to run, or `false` to refuse the
 * call with a `USER_DENIED` tool error.
 */
export type ToolConfirmCallback = (
  args: Record<string, unknown>,
  context: ToolExecutionContext,
) => boolean | Promise<boolean>;

/**
 * Gate a tool handler behind an explicit confirmation callback.
 *
 * When `confirm` returns `false`, the wrapped handler does not run and the
 * model receives a `USER_DENIED` error envelope so it can ask for an
 * alternative or stop. Respects `context.signal` before and after awaiting
 * confirmation.
 *
 * @param name - Tool name included in the `USER_DENIED` message.
 * @param handler - The handler to guard.
 * @param confirm - Approval callback invoked before each execution.
 * @returns A handler that runs only when `confirm` resolves to `true`.
 * @example
 * ```ts
 * const safeBash = confirmTool("run_bash", bashHandler, async (args) => {
 *   return await askUser(`Allow ${String(args.command)}?`);
 * });
 * ```
 */
export const confirmTool = (
  name: string,
  handler: ToolHandler,
  confirm: ToolConfirmCallback,
): ToolHandler => {
  return async (
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ) => {
    throwIfAborted(context.signal);
    const approved = await confirm(args, context);
    if (!approved) {
      return toolError(
        "USER_DENIED",
        `User rejected running ${name}. Ask for an alternative/clarification or stop.`,
      );
    }
    throwIfAborted(context.signal);
    return await handler(args, context);
  };
};
