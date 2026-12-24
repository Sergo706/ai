import { vi } from "vitest";
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
  ChatCompletionToolMessageParam,
  ChatCompletionUserMessageParam,
} from "openai/resources/chat/completions";
import type {
  PrepareTurnMessagesInput,
  ResolvedSummaryOptions,
  ToolRoundRecord,
} from "~/tools/execution/turnContext/types";
import type { ToolLoopContextOptions } from "~/types/ToolExecutionTypes";

export interface ToolErrorPayload {
  code: string;
  message: string;
}

/**
 * Parse the JSON string returned by `toolError()` so tests can assert exact
 * error codes and messages directly.
 */
export function parseToolError(result: unknown): ToolErrorPayload {
  if (typeof result !== "string") {
    throw new Error(
      `Expected JSON string from toolError(), received ${typeof result}`,
    );
  }
  const parsed = JSON.parse(result) as { error?: ToolErrorPayload };
  if (
    parsed.error === undefined ||
    typeof parsed.error.code !== "string" ||
    typeof parsed.error.message !== "string"
  ) {
    throw new Error(`Expected { error: { code, message } }, got: ${result}`);
  }
  return parsed.error;
}

/** Build one completed tool round with matching call ids and tool results. */
export function makeToolRound(
  round: number,
  results: readonly string[],
  options: {
    name?: string;
    args?: string;
    content?: string | null;
    mediaMessage?: ChatCompletionUserMessageParam;
  } = {},
): ToolRoundRecord {
  const name = options.name ?? "search";
  const args = options.args ?? '{"q":"x"}';
  const calls = results.map((_, index) => ({
    id: `call_${String(round)}_${String(index)}`,
    name,
    arguments: args,
  }));

  const assistantMessage: ChatCompletionAssistantMessageParam = {
    role: "assistant",
    content: options.content ?? null,
    tool_calls: calls.map((call) => ({
      id: call.id,
      type: "function" as const,
      function: { name: call.name, arguments: call.arguments },
    })),
  };

  const toolMessages: {
    toolName: string;
    message: ChatCompletionToolMessageParam;
  }[] = results.map((content, index) => ({
    toolName: name,
    message: {
      role: "tool" as const,
      tool_call_id:
        calls[index]?.id ?? `call_${String(round)}_${String(index)}`,
      content,
    },
  }));

  return {
    round,
    assistantMessage,
    toolMessages,
    ...(options.mediaMessage === undefined
      ? {}
      : { mediaMessage: options.mediaMessage }),
  };
}

/**
 * Text whose estimated size is exactly `tokens` at the given ratio.
 *
 * Token estimates are `ceil(length / charsPerToken)`, so tests that assert
 * budget boundaries need text of a known size rather than a rough guess.
 */
export function textOfTokens(
  tokens: number,
  charsPerToken = 1,
  fill = "x",
): string {
  const length = Math.floor(tokens * charsPerToken);
  if (Math.ceil(length / charsPerToken) !== tokens) {
    throw new Error(
      `Cannot build exactly ${String(tokens)} tokens at ${String(charsPerToken)} chars/token`,
    );
  }
  return fill.repeat(Math.ceil(length / fill.length)).slice(0, length);
}

/** Mid-turn context options with a generous window and exact 1 char/token math. */
export function makeLoopContext(
  overrides: Partial<ToolLoopContextOptions> = {},
): ToolLoopContextOptions {
  return {
    contextWindow: 100_000,
    reserveTokens: 0,
    charsPerToken: 1,
    ...overrides,
  };
}

/** A recorded call to a summarizer created by {@link makeSummarizer}. */
export interface SummarizerCall {
  prompt: string;
  options: ResolvedSummaryOptions;
}

/**
 * A scripted summarizer standing in for the paid LLM summary call.
 *
 * Responses are consumed in order and the last one repeats. An `Error` entry
 * rejects that call, so fallback branches are reachable without a provider.
 */
export function makeSummarizer(...responses: (string | Error)[]) {
  const calls: SummarizerCall[] = [];
  let index = 0;
  const summarize = vi.fn(
    async (prompt: string, options: ResolvedSummaryOptions) => {
      calls.push({ prompt, options });
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (response instanceof Error) throw response;
      return response;
    },
  );
  return { summarize, calls };
}

/** Default base conversation for turn preparation: one system, one user. */
export function makeBaseMessages(
  question = "question",
): ChatCompletionMessageParam[] {
  return [
    { role: "system", content: "sys" },
    { role: "user", content: question },
  ];
}

/** A complete `prepareTurnMessages` input with exact 1 char/token defaults. */
export function makeTurnInput(
  overrides: Partial<PrepareTurnMessagesInput> = {},
): PrepareTurnMessagesInput {
  return {
    baseMessages: makeBaseMessages(),
    rounds: [],
    summaryState: null,
    toolDefsTokens: 0,
    context: makeLoopContext(),
    chatMaxTokens: 1_000,
    roundIndex: 0,
    ...overrides,
  };
}

/**
 * List every way `messages` breaks the provider's tool-call protocol: each
 * assistant `tool_calls` message must be followed immediately by exactly one
 * `tool` message per call id, and no `tool` message may appear unanswered.
 *
 * Returns an empty list for a valid transcript, so tests can assert
 * `toEqual([])` and see the exact violation on failure.
 */
export function toolPairingViolations(
  messages: readonly ChatCompletionMessageParam[],
): string[] {
  const violations: string[] = [];
  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    if (message.role === "tool") {
      violations.push(
        `tool message ${message.tool_call_id} at ${String(index)} has no preceding tool call`,
      );
      index += 1;
      continue;
    }
    if (
      message.role === "assistant" &&
      Array.isArray(message.tool_calls) &&
      message.tool_calls.length > 0
    ) {
      const pending = new Set(message.tool_calls.map((call) => call.id));
      let cursor = index + 1;
      while (messages[cursor]?.role === "tool") {
        const id = (messages[cursor] as ChatCompletionToolMessageParam)
          .tool_call_id;
        if (!pending.delete(id)) {
          violations.push(
            `tool message ${id} at ${String(cursor)} does not answer the preceding call`,
          );
        }
        cursor += 1;
      }
      for (const id of pending) {
        violations.push(`tool call ${id} at ${String(index)} has no result`);
      }
      index = cursor;
      continue;
    }
    index += 1;
  }
  return violations;
}
