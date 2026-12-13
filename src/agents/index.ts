/**
 * Agent API: build one reusable agent and run turns against it.
 *
 * @example
 * ```ts
 * import { createAgent } from "@riavzon/ai/agents";
 *
 * const agent = await createAgent({
 *   model: { model: "gpt-4o-mini" },
 *   systemInstructions: "You are concise.",
 * });
 *
 * const { text } = await agent.complete({ message: "Hi" });
 * ```
 */
export { createAgent } from "./createAgent";
export type {
  Agent,
  AgentConfig,
  AttachmentInput,
  AttachmentOptions,
  AudioAttachmentOptions,
  ChatInput,
  ChatStream,
  ChatTurnResult,
  CompactionOptions,
  ConversationOptions,
  DisabledAttachmentOptions,
  DocumentAttachmentOptions,
  EmbeddingOptions,
  EnabledAudioAttachmentOptions,
  EnabledDocumentAttachmentOptions,
  EnabledImageAttachmentOptions,
  ImageAttachmentOptions,
  JsonChatInput,
  JsonOptions,
  ModelOptions,
  ModelRequestOptions,
  RunOptions,
  SemanticCacheOptions,
  ToolOptions,
} from "./types";
