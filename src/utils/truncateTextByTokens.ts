/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { estimateTextTokens, DEFAULT_CHARS_PER_TOKEN } from "./messageTokens";

export interface TruncateTextResult {
  /** Resulting text, either unchanged or head+tail truncated with a marker. */
  text: string;
  /** `true` when the input exceeded `maxTokens` and was shortened. */
  truncated: boolean;
  /** Estimated token count of the original input. */
  originalTokens: number;
  /** Estimated token count of `text`. */
  finalTokens: number;
}

function safeSliceStart(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (maxChars >= text.length) return text;
  const code = text.charCodeAt(maxChars - 1);
  return code >= 0xd800 && code <= 0xdbff
    ? text.slice(0, maxChars - 1)
    : text.slice(0, maxChars);
}

function safeSliceEnd(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (maxChars >= text.length) return text;
  const start = text.length - maxChars;
  const code = text.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff
    ? text.slice(start + 1)
    : text.slice(start);
}

/**
 * Truncate text to fit within `maxTokens` using head+tail preservation
 * (75% head / 25% tail by default) and an explicit marker so the model sees
 * both the opening structure and trailing errors or summaries.
 *
 * Slices never split a UTF-16 surrogate pair. When the marker leaves too
 * little room for a meaningful head/tail split, the result falls back to a
 * hard head-only cut.
 *
 * @param text - Text to truncate.
 * @param maxTokens - Maximum estimated tokens allowed for the result.
 * @param options - Estimator and marker tuning.
 * @param options.charsPerToken - Characters per token for the estimate; defaults to `DEFAULT_CHARS_PER_TOKEN`.
 * @param options.headRatio - Share of the remaining budget kept from the start (clamped 0.5–0.95; default 0.75).
 * @param options.label - Optional label placed in the truncation marker, e.g. a tool name.
 * @returns The resulting text, if it was truncated, and before/after token estimates.
 * @example
 * ```ts
 * const capped = truncateTextByTokens(toolOutput, 2_000, { label: "search" });
 * ```
 */
export function truncateTextByTokens(
  text: string,
  maxTokens: number,
  options: {
    charsPerToken?: number;
    headRatio?: number;
    label?: string;
  } = {},
): TruncateTextResult {
  const charsPerToken = options.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
  const originalTokens = estimateTextTokens(text, charsPerToken);
  const safeLimit = Math.max(1, Math.floor(maxTokens));

  if (originalTokens <= safeLimit) {
    return {
      text,
      truncated: false,
      originalTokens,
      finalTokens: originalTokens,
    };
  }

  const label = options.label ? `${options.label} ` : "";
  const buildMarker = (omittedTokens: number) =>
    `\n\n[... ${label}truncated ~${omittedTokens} tokens to fit ${safeLimit}-token limit (original ~${originalTokens} tokens) ...]\n\n`;

  const worstCaseMarker = buildMarker(originalTokens);
  const markerTokens = estimateTextTokens(worstCaseMarker, charsPerToken);
  const contentBudgetTokens = safeLimit - markerTokens;

  if (contentBudgetTokens <= 16) {
    const hardText = safeSliceStart(
      text,
      Math.max(1, Math.floor(safeLimit * charsPerToken)),
    );
    return {
      text: hardText,
      truncated: true,
      originalTokens,
      finalTokens: estimateTextTokens(hardText, charsPerToken),
    };
  }

  const headRatio = Math.min(0.95, Math.max(0.5, options.headRatio ?? 0.75));
  const totalContentChars = Math.floor(contentBudgetTokens * charsPerToken);
  const headChars = Math.floor(totalContentChars * headRatio);
  const tailChars = Math.max(0, totalContentChars - headChars);

  let head = safeSliceStart(text, headChars);
  let tail = tailChars > 0 ? safeSliceEnd(text, tailChars) : "";

  const headNewline = head.lastIndexOf("\n");
  if (headNewline > head.length * 0.85) {
    head = head.slice(0, headNewline);
  }
  if (tail.length > 0) {
    const tailNewline = tail.indexOf("\n");
    if (tailNewline !== -1 && tailNewline < tail.length * 0.15) {
      tail = tail.slice(tailNewline + 1);
    }
  }

  const keptTokens =
    estimateTextTokens(head, charsPerToken) +
    estimateTextTokens(tail, charsPerToken);
  const omittedTokens = Math.max(1, originalTokens - keptTokens);
  const combined = `${head}${buildMarker(omittedTokens)}${tail}`;

  return {
    text: combined,
    truncated: true,
    originalTokens,
    finalTokens: estimateTextTokens(combined, charsPerToken),
  };
}
