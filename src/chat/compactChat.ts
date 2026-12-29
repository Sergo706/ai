import type { ChatCompletionMessageParam } from "openai/resources";
import {
  estimateMessagesTokens,
  estimateNonTextPartTokens,
} from "../utils/messageTokens";
import {
  Compaction,
  CompactionOutcome,
  CompactionState,
  HistoryMessage,
  HistoryReplayOptions,
} from "../types/Compaction";
import { buildUserContent } from "./messageContent";
import { ToolMediaImage } from "./media/types";
import { renderToolResult } from "./media/utils";
import { buildToolMediaMessage } from "./media/buildToolMediaMessage";
import { ToolImagePart } from "../types";

/** No compaction has ever run for this conversation. */
export const EMPTY_COMPACTION_STATE: CompactionState = {
  summary: null,
  throughMessageId: null,
};

function toMessage(message: HistoryMessage): ChatCompletionMessageParam {
  if (message.role === "user") {
    return {
      role: "user",
      content: buildUserContent(message.parts ?? [], message.message),
    };
  }

  return { role: "assistant", content: message.message };
}

function storedReasoningText(
  trace: HistoryMessage["trace"],
): string | undefined {
  const rounds = trace?.reasoning;
  if (!rounds || rounds.length === 0) return undefined;
  const text = rounds
    .map((entry) => entry.text.trim())
    .filter((part) => part.length > 0)
    .join("\n\n");
  return text.length > 0 ? text : undefined;
}

function withReasoning<T extends ChatCompletionMessageParam>(
  message: T,
  reasoning: string | undefined,
): T {
  if (reasoning === undefined) return message;
  return { ...message, reasoning_content: reasoning };
}

/**
 * One stored message as provider messages.
 *
 * An assistant message that called tools expands into the call plus one `tool`
 * message per step, so a replay still matches the recorded trace.
 *
 * @param message - One stored turn.
 * @returns Provider messages for that turn, in order.
 */
export function historyToMessages(
  message: HistoryMessage,
  options: HistoryReplayOptions = {},
): ChatCompletionMessageParam[] {
  if (message.role !== "assistant") return [toMessage(message)];

  const reasoning =
    options.includeReasoning === true
      ? storedReasoningText(message.trace)
      : undefined;

  const steps = message.trace?.steps ?? [];
  if (steps.length === 0) {
    return [withReasoning(toMessage(message), reasoning)];
  }

  const toolMessages: ChatCompletionMessageParam[] = [];
  const toolImages: ToolMediaImage[] = [];

  for (const step of steps) {
    const rendered = renderToolResult(step.result, step.parts ?? []);

    toolMessages.push({
      role: "tool",
      tool_call_id: step.id,
      content: rendered.text,
    });

    if (options.includeToolImages === true) {
      for (const part of rendered.images) {
        toolImages.push({
          toolName: step.name,
          toolCallId: step.id,
          part:
            options.imageDetail === undefined
              ? part
              : {
                  type: "image_url",
                  image_url: {
                    ...part.image_url,
                    detail: options.imageDetail,
                  },
                },
        });
      }
    }
  }

  const messages: ChatCompletionMessageParam[] = [
    withReasoning(
      {
        role: "assistant",
        content: null,
        tool_calls: steps.map((step) => ({
          id: step.id,
          type: "function" as const,
          function: {
            name: step.name,
            arguments: JSON.stringify(step.args ?? {}),
          },
        })),
      },
      reasoning,
    ),
    ...toolMessages,
  ];

  if (options.includeToolImages === true && toolImages.length > 0) {
    const media = buildToolMediaMessage(toolImages, {
      maxImages: options.maxToolImagesPerTurn ?? 8,
      ...(options.imageDetail === undefined
        ? {}
        : { detail: options.imageDetail }),
    });
    if (media !== undefined) messages.push(media);
  }

  messages.push({ role: "assistant", content: message.message });
  return messages;
}

function formatSummaryNote(summary: string): string {
  return `[System Note: Earlier conversation summary: ${summary}]`;
}

function summaryMessage(summary: string | null): ChatCompletionMessageParam[] {
  if (!summary) return [];
  return [{ role: "system", content: formatSummaryNote(summary) }];
}

function leadingSystemMessage(
  systemPrompt: string | undefined,
  summary: string | null,
): ChatCompletionMessageParam[] {
  const parts: string[] = [];
  if (systemPrompt && systemPrompt.trim().length > 0) {
    parts.push(systemPrompt);
  }
  if (summary) {
    parts.push(formatSummaryNote(summary));
  }
  if (parts.length === 0) return [];
  return [{ role: "system", content: parts.join("\n\n") }];
}

function imageSummaryPlaceholder(part: ToolImagePart): string {
  const tokens = estimateNonTextPartTokens(part);
  return `[image attachment: detail=${part.image_url.detail}, ~${String(tokens)} tokens; image content is not included in this text summary]`;
}

function summaryBlock(message: HistoryMessage): string {
  const blocks: string[] = [];

  const userParts =
    message.role === "user"
      ? (message.parts ?? []).map((part) =>
          part.type === "text" ? part.text : imageSummaryPlaceholder(part),
        )
      : [];

  const text = [message.message, ...userParts]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");

  if (text.length > 0) blocks.push(`${message.role}: ${text}`);

  for (const step of message.trace?.steps ?? []) {
    const rendered = renderToolResult(step.result, step.parts ?? []);

    const imageNotes = rendered.images.map(imageSummaryPlaceholder);

    const stepText = [rendered.text, ...imageNotes]
      .filter((part) => part.trim().length > 0)
      .join("\n\n");

    if (stepText.length > 0) {
      blocks.push(`tool result: ${stepText}`);
    }
  }

  return blocks.join("\n\n");
}

function buildSummaryPrompt(
  previousSummary: string | null,
  messages: HistoryMessage[],
): string {
  const transcript = messages
    .map(summaryBlock)
    .filter((block) => block.length > 0)
    .join("\n\n");

  const carryOver = previousSummary
    ? `Existing summary of the conversation so far:\n${previousSummary}\n\n`
    : "";

  return (
    carryOver +
    `Merge the existing summary (if any) with the new conversation excerpt below ` +
    `into one concise, factual summary of the entire conversation.\n` +
    `- Preserve key facts, figures and decisions\n` +
    `- Preserve user preferences and constraints\n` +
    `- Preserve open requests and established context\n` +
    `- Do not include pleasantries\n` +
    `- Do not invent anything that is not in the text\n\n` +
    `New conversation excerpt:\n${transcript}`
  );
}

/**
 * Fold older messages into the rolling summary when the history grows too long.
 *
 * Keeps the newest `keepRecentMessages` verbatim and summarises whatever would
 * push the history past `tokenThreshold`. Returns the messages untouched when
 * the history already fits.
 *
 * When `systemPrompt` is provided, any summary note is appended to that single
 * `system` message instead of emitting a second `{ role: "system" }` entry.
 * `systemPrompt` is never counted toward `tokenThreshold`.
 *
 * @param history - The conversation so far, oldest first.
 * @param state - Where the previous summary ended.
 * @param compaction - Thresholds and how many messages to keep.
 * @param summarize - Performs the summary call, so the caller owns the model.
 * @param systemPrompt - Optional system prompt to merge with the summary note.
 * @returns The messages to send, the estimated tokens, and the new watermark.
 */
export async function compactHistory(
  history: HistoryMessage[],
  state: CompactionState,
  compaction: Compaction,
  summarize: (prompt: string) => Promise<string>,
  systemPrompt?: string,
  replayOptions?: HistoryReplayOptions,
): Promise<CompactionOutcome> {
  const { keepRecentMessages, tokenThreshold } = compaction;

  const budget = Math.max(0, tokenThreshold - (compaction.reserveTokens ?? 0));
  const watermark = state.throughMessageId ?? Number.NEGATIVE_INFINITY;
  const pending = history.filter((m) => m.id > watermark);

  const keepCount = Math.max(0, Math.floor(keepRecentMessages));
  const recent = keepCount > 0 ? pending.slice(-keepCount) : [];
  const older = pending.slice(0, pending.length - recent.length);

  const toMessages = (messages: HistoryMessage[]) =>
    messages.flatMap((message) => historyToMessages(message, replayOptions));

  const pendingMessages = toMessages(pending);
  const currentForEstimate: ChatCompletionMessageParam[] = [
    ...summaryMessage(state.summary),
    ...pendingMessages,
  ];
  const estimatedTokens = estimateMessagesTokens(currentForEstimate);

  if (estimatedTokens <= budget || older.length === 0) {
    return {
      messages: [
        ...leadingSystemMessage(systemPrompt, state.summary),
        ...pendingMessages,
      ],
      estimatedTokens,
      update: { ...state, changed: false },
    };
  }

  const summary = await summarize(buildSummaryPrompt(state.summary, older));
  const throughMessageId = older[older.length - 1].id;
  const recentMessages = toMessages(recent);

  const compactedForEstimate: ChatCompletionMessageParam[] = [
    ...summaryMessage(summary),
    ...recentMessages,
  ];

  return {
    messages: [
      ...leadingSystemMessage(systemPrompt, summary),
      ...recentMessages,
    ],
    estimatedTokens: estimateMessagesTokens(compactedForEstimate),
    update: { summary, throughMessageId, changed: true },
  };
}
