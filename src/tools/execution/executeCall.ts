import { renderToolResult } from "../../chat/media/utils";
import type { ParsedFilePart, ToolImagePart } from "../../types/MessageContent";
import type { ToolLoopMediaOptions } from "../../types/ToolMedia";
import { resolveToolMedia } from "../toolMedia";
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

function allocateBudgets(counts: readonly number[], budget: number): number[] {
  let left = budget;
  const open = new Set(counts.map((_, i) => i));
  const out = new Array<number>(counts.length).fill(0);

  for (let changed = true; changed && open.size > 0;) {
    changed = false;
    const share = Math.floor(left / open.size);
    for (const i of [...open]) {
      if (counts[i] <= share) {
        out[i] = counts[i];
        left -= counts[i];
        open.delete(i);
        changed = true;
      }
    }
  }

  if (open.size > 0) {
    const base = Math.floor(left / open.size);
    let extra = left - base * open.size;
    for (const i of open) {
      out[i] = base + (extra > 0 ? 1 : 0);
      if (extra > 0) extra -= 1;
    }
  }

  return out;
}

function capResultAndParts(
  serialized: string,
  parts: readonly ParsedFilePart[],
  maxResultTokens: number,
  charsPerToken: number | undefined,
  label: string,
): { result: string; parts: ParsedFilePart[] } {
  if (!parts.some((p) => p.type === "text")) {
    return {
      result: capSerializedResult(
        serialized,
        maxResultTokens,
        charsPerToken,
        label,
      ),
      parts: [...parts],
    };
  }

  const ratio = charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
  if (
    estimateTextTokens(renderToolResult(serialized, parts).text, ratio) <=
    maxResultTokens
  ) {
    return { result: serialized, parts: [...parts] };
  }

  const entries: { partIndex: number; text: string; tokens: number }[] = [];
  if (serialized.trim().length > 0) {
    entries.push({
      partIndex: -1,
      text: serialized,
      tokens: estimateTextTokens(serialized, ratio),
    });
  }
  parts.forEach((part, partIndex) => {
    if (part.type === "text") {
      entries.push({
        partIndex,
        text: part.text,
        tokens: estimateTextTokens(part.text, ratio),
      });
    }
  });

  let keptCount = entries.length;
  while (
    keptCount > 1 &&
    maxResultTokens - estimateTextTokens("\n\n".repeat(keptCount - 1), ratio) <
      keptCount
  ) {
    keptCount -= 1;
  }

  const kept = entries.slice(0, keptCount);
  const sepTokens =
    kept.length > 1
      ? estimateTextTokens("\n\n".repeat(kept.length - 1), ratio)
      : 0;
  const budgets = allocateBudgets(
    kept.map((e) => e.tokens),
    Math.max(1, maxResultTokens - sepTokens),
  );

  let nextResult = serialized;
  const cappedByIndex = new Map<number, string>();
  const truncateOpts = {
    ...(charsPerToken === undefined ? {} : { charsPerToken }),
    label,
  };

  kept.forEach((entry, i) => {
    if (entry.partIndex === -1) {
      nextResult = capSerializedResult(
        entry.text,
        budgets[i],
        charsPerToken,
        label,
      );
    } else {
      cappedByIndex.set(
        entry.partIndex,
        truncateTextByTokens(entry.text, budgets[i], truncateOpts).text,
      );
    }
  });

  const nextParts: ParsedFilePart[] = [];
  parts.forEach((part, index) => {
    if (part.type === "image_url") nextParts.push(part);
    else {
      const text = cappedByIndex.get(index);
      if (text !== undefined) nextParts.push({ type: "text", text });
    }
  });

  return { result: nextResult, parts: nextParts };
}

export interface ToolCallExecution {
  /** Handler text after `maxResultTokens`; stored on the step as `result`. */
  result: string;
  /** Attachment parts; stored on the step as `parts`. */
  parts: ParsedFilePart[];
  /** Exact text for the `role: "tool"` message. */
  content: string;
  /** Image parts for this round's synthetic user message. */
  images: ToolImagePart[];
}

function failed(payload: string): ToolCallExecution {
  return { result: payload, parts: [], content: payload, images: [] };
}

export async function executeToolCallWithMedia(
  call: ToolCall,
  allowedNames: ReadonlySet<string>,
  executor: ToolExecutor | undefined,
  handlers: Readonly<Record<string, ToolHandler>> | undefined,
  context: ToolExecutionContext,
  options: {
    serializeForModel?: (result: unknown) => string;
    maxResultTokens?: number;
    charsPerToken?: number;
    media?: ToolLoopMediaOptions;
  },
): Promise<ToolCallExecution> {
  if (call.type !== "function") {
    return failed(
      toolError("UNSUPPORTED_TOOL_TYPE", "Only function tools are supported."),
    );
  }

  if (!allowedNames.has(call.function.name)) {
    return failed(
      toolError(
        "UNKNOWN_TOOL",
        `Tool '${call.function.name}' is not advertised.`,
      ),
    );
  }

  const args = parseToolArguments(call.function.arguments);
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return failed(
      toolError(
        "INVALID_ARGUMENTS",
        "Tool arguments must be a valid JSON object.",
      ),
    );
  }

  const handler =
    handlers && Object.hasOwn(handlers, call.function.name)
      ? handlers[call.function.name]
      : undefined;
  if (!executor && !handler) {
    return failed(
      toolError(
        "MISSING_HANDLER",
        `No handler registered for '${call.function.name}'.`,
      ),
    );
  }

  throwIfAborted(context.signal);

  try {
    let rawResult: unknown;
    if (executor) {
      rawResult = await executor(
        call.function.name,
        args as Record<string, unknown>,
        context,
      );
    } else if (handler) {
      rawResult = await handler(args as Record<string, unknown>, context);
    }

    throwIfAborted(context.signal);

    const resolved = await resolveToolMedia(
      rawResult,
      { toolName: call.function.name, toolCallId: call.id },
      options.media,
      context.signal,
    );

    const serialized = serializeToolResult(
      resolved.rawContent,
      options.serializeForModel,
    );
    const capped =
      options.maxResultTokens === undefined
        ? { result: serialized, parts: resolved.parts }
        : capResultAndParts(
            serialized,
            resolved.parts,
            options.maxResultTokens,
            options.charsPerToken,
            call.function.name,
          );

    const rendered = renderToolResult(capped.result, capped.parts);
    return {
      result: capped.result,
      parts: capped.parts,
      content: rendered.text,
      images: rendered.images,
    };
  } catch (err: unknown) {
    if (err instanceof RequestAbortedError) throw err;
    throwIfAborted(context.signal);
    return failed(
      toolError(
        "TOOL_EXECUTION_FAILED",
        "Tool execution or result serialization failed.",
      ),
    );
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
  const outcome = await executeToolCallWithMedia(
    call,
    allowedNames,
    executor,
    handlers,
    context,
    { serializeForModel, maxResultTokens, charsPerToken },
  );
  return outcome.content;
}
