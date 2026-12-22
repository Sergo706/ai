import { RequestAbortedError, throwIfAborted } from "./errors";
import { parseToolArguments, serializeToolResult, toolError } from "./protocol";
import type {
  ToolCall,
  ToolExecutionContext,
  ToolExecutor,
  ToolHandler,
} from "../../types/ToolExecutionTypes";
import {
  DEFAULT_CHARS_PER_TOKEN,
  estimateTextTokens,
  truncateTextByTokens,
} from "~~/src/utils";

function capSerializedResult(
  serialized: string,
  maxResultTokens: number,
  charsPerToken: number | undefined,
  label: string,
): string {
  const ratio = charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
  const truncateOptions = {
    ...(charsPerToken === undefined ? {} : { charsPerToken }),
    label,
  };
  const truncated = truncateTextByTokens(
    serialized,
    maxResultTokens,
    truncateOptions,
  );
  if (!truncated.truncated || !serialized.startsWith('{"error":')) {
    return truncated.text;
  }

  try {
    const parsed = JSON.parse(serialized) as {
      error?: { code?: unknown; message?: unknown };
    };
    if (
      parsed.error === undefined ||
      typeof parsed.error !== "object" ||
      typeof parsed.error.message !== "string"
    ) {
      return truncated.text;
    }

    const code =
      typeof parsed.error.code === "string" ? parsed.error.code : "TOOL_ERROR";
    const prefix = JSON.stringify({ error: { code, message: "" } });
    let budget = Math.max(
      1,
      maxResultTokens - estimateTextTokens(prefix, ratio),
    );

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const message = truncateTextByTokens(
        parsed.error.message,
        budget,
        truncateOptions,
      ).text;
      const candidate = JSON.stringify({ error: { code, message } });
      const tokens = estimateTextTokens(candidate, ratio);
      if (tokens <= maxResultTokens) return candidate;
      budget = Math.max(1, budget - (tokens - maxResultTokens) - 2);
    }

    const minimal = JSON.stringify({
      error: {
        code,
        message: truncateTextByTokens(parsed.error.message, 1, truncateOptions)
          .text,
      },
    });
    return estimateTextTokens(minimal, ratio) <= maxResultTokens
      ? minimal
      : truncated.text;
  } catch {
    return truncated.text;
  }
}

export async function executeToolCall(
  call: ToolCall,
  allowedNames: ReadonlySet<string>,
  executor: ToolExecutor | undefined,
  handlers: Readonly<Record<string, ToolHandler>> | undefined,
  context: ToolExecutionContext,
  serializeForModel?: (result: unknown) => string,
  maxResultTokens?: number,
  charsPerToken?: number,
): Promise<string> {
  if (call.type !== "function") {
    return toolError(
      "UNSUPPORTED_TOOL_TYPE",
      "Only function tools are supported.",
    );
  }

  if (!allowedNames.has(call.function.name)) {
    return toolError(
      "UNKNOWN_TOOL",
      `Tool '${call.function.name}' is not advertised.`,
    );
  }

  const args = parseToolArguments(call.function.arguments);
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return toolError(
      "INVALID_ARGUMENTS",
      "Tool arguments must be a valid JSON object.",
    );
  }

  const handler =
    handlers && Object.hasOwn(handlers, call.function.name)
      ? handlers[call.function.name]
      : undefined;
  if (!executor && !handler) {
    return toolError(
      "MISSING_HANDLER",
      `No handler registered for '${call.function.name}'.`,
    );
  }

  throwIfAborted(context.signal);

  try {
    let result: unknown;
    if (executor) {
      result = await executor(
        call.function.name,
        args as Record<string, unknown>,
        context,
      );
    } else if (handler) {
      result = await handler(args as Record<string, unknown>, context);
    }

    throwIfAborted(context.signal);

    const serialized = serializeToolResult(result, serializeForModel);

    return maxResultTokens === undefined
      ? serialized
      : capSerializedResult(
          serialized,
          maxResultTokens,
          charsPerToken,
          call.function.name,
        );
  } catch (err: unknown) {
    if (err instanceof RequestAbortedError) throw err;
    throwIfAborted(context.signal);
    return toolError(
      "TOOL_EXECUTION_FAILED",
      "Tool execution or result serialization failed.",
    );
  }
}
