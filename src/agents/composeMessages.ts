import type {
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
} from "openai/resources";

/**
 * Builds the message list for one turn: system instructions, then history, then
 * the new ask.
 *
 *
 * The system prompt is composed per turn rather than stored, because the user
 * context (locale, timezone, clock) changes between turns on one conversation.
 *
 * @param args.systemInstructions - The agent's identity, written once.
 * @param args.userContext - Pre-formatted context lines, or `""` for none.
 * @param args.history - Already-converted and compacted history.
 * @param args.message - The user's message for this turn, plus any attachments.
 * Text-only attachments arrive as one string; images use content parts.
 * @returns Provider-ready messages, ready to send as-is.
 *
 * @example
 * ```ts
 * const messages = composeMessages({
 *   systemInstructions: "You are concise.",
 *   userContext: "",
 *   history: [],
 *   message: "Hi",
 * });
 * ```
 */
export function composeMessages(args: {
  systemInstructions: string;
  userContext: string;
  skillsContext?: string;
  history: readonly ChatCompletionMessageParam[];
  message: string | ChatCompletionContentPart[];
}): ChatCompletionMessageParam[] {
  const baseSystem = `${args.systemInstructions}${args.userContext}`;
  const systemParts: string[] = [];
  if (baseSystem.trim().length > 0) {
    systemParts.push(baseSystem);
  }
  if (
    args.skillsContext !== undefined &&
    args.skillsContext.trim().length > 0
  ) {
    systemParts.push(args.skillsContext.trim());
  }

  let historyStart = 0;
  while (historyStart < args.history.length) {
    const entry = args.history[historyStart];
    if (entry.role !== "system" || typeof entry.content !== "string") break;
    if (entry.content.trim().length > 0) {
      systemParts.push(entry.content);
    }
    historyStart += 1;
  }

  const systemMessages: ChatCompletionMessageParam[] =
    systemParts.length > 0
      ? [{ role: "system", content: systemParts.join("\n\n") }]
      : [];

  return [
    ...systemMessages,
    ...args.history.slice(historyStart),
    { role: "user", content: args.message },
  ];
}
