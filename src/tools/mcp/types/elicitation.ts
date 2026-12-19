import type {
  ElicitRequestParams,
  ElicitResult,
} from "@modelcontextprotocol/client";

/** Elicitation mode advertised in MCP client capabilities. */
export type McpElicitationMode = "form" | "url";

/** Context handed to an {@link McpElicitationHandler}. */
export interface McpElicitationContext {
  /** Namespace of the MCP server requesting user input, if configured. */
  namespace?: string;
  /** Aborted if the server cancels the elicitation request. */
  signal: AbortSignal;
}

/**
 * Callback invoked when an MCP server requests user input via
 * `elicitation/create` (or 2026-07-28 `input_required` auto-fulfilment).
 */
export type McpElicitationHandler = (
  params: ElicitRequestParams,
  context: McpElicitationContext,
) => ElicitResult | Promise<ElicitResult>;

/** Explicit elicitation handler and capability modes for one MCP server. */
export interface McpElicitationOptions {
  /** Callback handling incoming `elicitation/create` requests. */
  handler: McpElicitationHandler;
  /**
   * Elicitation modes advertised in client capabilities.
   *
   * @default ["form"]
   */
  modes?: readonly McpElicitationMode[];
}
