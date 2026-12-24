import {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
  ChatCompletionToolMessageParam,
  ChatCompletionUserMessageParam,
} from "openai/resources";
import {
  ToolLoopContextOptions,
  ToolContextCompactionInfo,
} from "~~/src/types";

/**
 * One completed tool round, kept atomically so pruning never separates an
 * assistant `tool_calls` message from its matching `tool` responses.
 */
export interface ToolRoundRecord {
  /** 0-based round number, matching the tool loop log. */
  round: number;
  /** Assistant message carrying the tool calls requested in this round. */
  assistantMessage: ChatCompletionAssistantMessageParam;
  /** Tool results paired with `assistantMessage.tool_calls`, in call order. */
  toolMessages: readonly {
    /** Tool name, used as the label in tombstones and summary prompts. */
    toolName: string;
    /** Provider tool-result message matching one tool call id. */
    message: ChatCompletionToolMessageParam;
  }[];
  /**
   * Synthetic user message carrying images produced by this round's tools.
   *
   * Pruning an older round drops this message on purpose: the text markers
   * stay in `toolMessages`, while the image payloads leave the prompt.
   */
  mediaMessage?: ChatCompletionUserMessageParam;
}

/** Ephemeral rolling summary produced during one tool loop. */
export interface MidTurnSummaryState {
  /** Highest 0-based round already folded into `text`. */
  throughRound: number;
  /** Concise factual summary of the folded rounds. */
  text: string;
}

/** Normalized settings for one mid-turn summary call. */
export interface ResolvedSummaryOptions {
  /** Maximum output tokens for the summary completion. */
  maxTokens: number;
  /** Sampling temperature for the summary completion. */
  temperature: number;
  /** Optional model override; defaults to the tool-loop model. */
  model?: string;
}

/** Input for one stateless message-preparation pass. */
export interface PrepareTurnMessagesInput {
  /** Immutable system, history and current-user messages for this turn. */
  baseMessages: readonly ChatCompletionMessageParam[];
  /** Completed tool rounds accumulated during the current turn. */
  rounds: readonly ToolRoundRecord[];
  /** Optional messages appended after the tool rounds, e.g. the final-answer note. */
  trailingMessages?: readonly ChatCompletionMessageParam[];
  /** Rolling summary carried from earlier rounds of this same turn, if any. */
  summaryState: MidTurnSummaryState | null;
  /** Precomputed token estimate for the advertised tool definitions. */
  toolDefsTokens: number;
  /** Stateless context budget and compaction settings. */
  context: ToolLoopContextOptions;
  /** Completion token cap used to compute the default reserve when needed. */
  chatMaxTokens: number;
  /** Current 0-based round index, or the next index for the final request. */
  roundIndex: number;
  /** Upward-only multiplier derived from provider prompt-token usage. */
  calibrationFactor?: number;
  /** Abort signal forwarded to the optional summary call. */
  signal?: AbortSignal;
  /** Performs one mid-turn summary completion when `context.summarize` is enabled. */
  summarize?: (
    prompt: string,
    options: ResolvedSummaryOptions,
  ) => Promise<string>;
}

/** Prompt assembled for the next provider call plus state for later rounds. */
export interface PrepareTurnMessagesResult {
  /** Messages to send to the provider, compacted if needed. */
  messages: ChatCompletionMessageParam[];
  /** Estimated request input tokens, including tool definitions and calibration. */
  estimatedTokens: number;
  /** Updated rolling summary state, or `null` when no summary exists. */
  summaryState: MidTurnSummaryState | null;
  /** Details of the compaction applied on this pass, or `null` when untouched. */
  compactionInfo: ToolContextCompactionInfo | null;
}

/** Internal split of base messages and tool rounds before tiered compaction. */
export interface RenderedTurn {
  /** Base messages, immutable unless the last-resort trimmer replaces them. */
  base: ChatCompletionMessageParam[];
  /** Synthetic assistant/user messages bridging a rolling summary. */
  summaryBridge: ChatCompletionMessageParam[];
  /** Pruned older tool rounds grouped atomically per round. */
  olderGroups: ChatCompletionMessageParam[][];
  /** Most recent tool rounds kept verbatim, or truncated when needed. */
  kept: ToolRoundRecord[];
}
