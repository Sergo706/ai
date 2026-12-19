import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import type { ToolSpec } from "../../toolRegistry";
import type { McpServerInfo } from "./cache";
import type { McpHealthCheckOptions, McpServerHealth } from "./health";
import type { McpServerInstruction } from "./observability";
import type {
  McpGetPromptOptions,
  McpPrompt,
  McpPromptResult,
} from "./prompts";
import type {
  McpReadResourceOptions,
  McpReadResourceResult,
  McpResource,
  McpResourceTemplate,
} from "./resources";

/** The result of connecting to one or more MCP servers. */
export interface McpToolset {
  /**
   * OpenAI function definitions, ready to pass next to native tools.
   *
   * Mutated in place by `refresh()` and cleared on `close()`.
   */
  definitions: ChatCompletionFunctionTool[];
  /**
   * One executable spec per advertised tool, carrying the server's `policy`.
   *
   * Mutated in place by `refresh()` and cleared on `close()`.
   */
  specs: ToolSpec[];
  /**
   * Resources discovered across servers that advertise the `resources`
   * capability. Mutated in place by `refresh()` and cleared on `close()`.
   */
  resources: McpResource[];
  /**
   * Resource URI templates discovered across servers that advertise the
   * `resources` capability. Mutated in place by `refresh()` and cleared on
   * `close()`.
   */
  resourceTemplates: McpResourceTemplate[];
  /**
   * Prompts discovered across servers that advertise the `prompts` capability.
   * Mutated in place by `refresh()` and cleared on `close()`.
   */
  prompts: McpPrompt[];
  /**
   * Non-empty server instructions returned during `server/discover` or
   * `initialize`.
   *
   * Never auto-injected into agent prompts — opt in per trusted namespace.
   * Preserved across `refresh()` and cleared on `close()`.
   */
  instructions: McpServerInstruction[];
  /**
   * Negotiated protocol metadata for each connected server.
   *
   * Preserved across `refresh()` and cleared on `close()`.
   */
  servers: McpServerInfo[];
  /**
   * Read a resource by URI from a connected server.
   *
   * Returns both the raw MCP `contents` and parsed `text` (honoring the
   * server's `contentParsers` for binary resource blobs).
   */
  readResource: (
    uri: string,
    options?: McpReadResourceOptions,
  ) => Promise<McpReadResourceResult>;
  /**
   * Fetch and render a prompt by name from a connected server.
   *
   * Returns both the raw MCP `messages` and OpenAI-ready `chatMessages`.
   */
  getPrompt: (
    name: string,
    args?: Record<string, string>,
    options?: McpGetPromptOptions,
  ) => Promise<McpPromptResult>;
  /**
   * Probe connected MCP servers for liveness without altering cached catalogs.
   *
   * Sends `server/discover` on `2026-07-28+` connections (where `ping` was
   * removed) and `ping` on `2025-*` legacy connections. Individual server
   * failures resolve with `ok: false` instead of rejecting; passing an unknown
   * `namespace` rejects.
   */
  checkHealth: (options?: McpHealthCheckOptions) => Promise<McpServerHealth[]>;
  /**
   * Re-reads every server's tool, resource, resource template, and prompt lists
   * (passing `cacheMode: "refresh"` to bypass fresh `ttlMs` cache entries) and
   * rewrites all catalog arrays in place.
   */
  refresh: () => Promise<void>;
  /** Closes every connection and clears all arrays. Safe to call more than once. */
  close: () => Promise<void>;
}
