import type { Progress } from "@modelcontextprotocol/client";

/** Which MCP operation emitted a progress notification. */
export type McpProgressOperation = "tool" | "resource" | "prompt";

/** Context handed to an {@link McpProgressHandler}. */
export interface McpProgressContext {
  /** Namespace of the MCP server sending progress, if configured. */
  namespace?: string;
  /** Which MCP operation is running (`"tool"`, `"resource"`, or `"prompt"`). */
  operation: McpProgressOperation;
  /** Server tool name, resource URI, or prompt name. */
  target: string;
  /** OpenAI tool call ID when `operation === "tool"`. */
  toolCallId?: string;
}

/** Callback invoked when an MCP server emits a `notifications/progress` update. */
export type McpProgressHandler = (
  progress: Progress,
  context: McpProgressContext,
) => void;

/** Server-wide usage instructions returned during `server/discover` or `initialize`. */
export interface McpServerInstruction {
  /** Namespace of the server that sent these instructions, if configured. */
  namespace?: string;
  /** Non-empty usage instructions returned by the server. */
  instructions: string;
}
