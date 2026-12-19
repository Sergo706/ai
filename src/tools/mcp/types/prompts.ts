import type { Prompt, PromptMessage } from "@modelcontextprotocol/client";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

/** One MCP prompt entry discovered via `prompts/list`. */
export type McpPrompt = Prompt & {
  /** Namespace of the server that advertised this prompt, if configured. */
  namespace?: string;
};

/** Options for `McpToolset.getPrompt()`. */
export interface McpGetPromptOptions {
  /** Disambiguate which MCP server owns the prompt when multiple servers share a name. */
  namespace?: string;
  /** Cancel the in-flight `prompts/get` request. */
  signal?: AbortSignal;
}

/** Result of rendering one MCP prompt via `McpToolset.getPrompt()`. */
export interface McpPromptResult {
  /** Prompt name on the MCP server. */
  name: string;
  /** Namespace of the server that served the prompt, if configured. */
  namespace?: string;
  /** Optional prompt description returned by the server. */
  description?: string;
  /** Raw MCP prompt messages returned by `prompts/get`. */
  messages: PromptMessage[];
  /** Prompt messages converted to OpenAI `ChatCompletionMessageParam[]`. */
  chatMessages: ChatCompletionMessageParam[];
}
