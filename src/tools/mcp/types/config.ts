import type {
  AuthProvider,
  OAuthClientProvider,
  VersionNegotiationOptions,
} from "@modelcontextprotocol/client";
import type { ToolSpec } from "../../toolRegistry";
import type { McpCacheOptions } from "./cache";
import type { McpContentParserOptions } from "./contentParsers";
import type {
  McpElicitationHandler,
  McpElicitationOptions,
} from "./elicitation";
import type { McpProgressHandler } from "./observability";

/** Authentication strategy for a Streamable HTTP MCP server. */
export type McpAuth =
  | { type: "none" }
  | { type: "bearer"; token: string | (() => string | Promise<string>) }
  | { type: "headers"; headers: Record<string, string> }
  | { type: "oauth"; provider: AuthProvider | OAuthClientProvider };

/**
 * Defaults every tool from one server inherits.
 *
 * `ToolSpec` minus `name`, `make`, and `definitions`, which come from each
 * server's discovered tool list.
 */
export type McpToolPolicy = Omit<ToolSpec, "name" | "make" | "definitions">;

/** How a stdio MCP child process's stderr stream is handled. */
export type McpStdioStderr = "pipe" | "inherit" | "ignore";

/** Fields shared by every MCP server transport configuration. */
export interface McpServerBaseConfig {
  /** Prefix applied to every tool name this server exposes. */
  namespace?: string;
  /**
   * Which of the server's tools to drop.
   *
   * Array form drops listed names; function form drops tools returning `true`.
   * Both match the server's original tool name before `namespace` is prepended.
   */
  exclude?: readonly string[] | ((toolName: string) => boolean);
  /** Handshake identity. Defaults to `{ name: "ai", version: "1.0.0" }`. */
  clientInfo?: { name: string; version: string };
  /** Shared policy applied to every tool this server exposes. */
  policy?: McpToolPolicy;
  /**
   * Parser config for binary tool-result and resource content blocks.
   *
   * @default every parser enabled with its own defaults
   */
  contentParsers?: McpContentParserOptions;
  /**
   * Protocol version negotiation policy forwarded to the MCP `Client`.
   *
   * Defaults to `{ mode: "auto" }` for Streamable HTTP servers and
   * `{ mode: "legacy" }` for stdio servers (avoiding the extra sibling-process
   * probe spawn unless opted in for 2026-07-28 stdio features).
   */
  versionNegotiation?: VersionNegotiationOptions;
  /**
   * Per-request timeout in milliseconds forwarded to MCP RPCs (`connect`,
   * `tools/list`, `tools/call`, `resources/*`, `prompts/*`).
   *
   * Falls back to the MCP SDK default (`60_000` ms) when omitted.
   */
  requestTimeoutMs?: number;
  /**
   * Reset the per-request timeout deadline whenever the server emits a
   * `notifications/progress` update for that call.
   *
   * Useful for long-running tools (such as media encoding or scraping) that
   * report steady progress while still failing quickly if they hang.
   *
   * @default false
   */
  resetTimeoutOnProgress?: boolean;
  /**
   * Hard upper bound in milliseconds for a single MCP call when
   * `resetTimeoutOnProgress` is enabled, so an endlessly ticking server cannot
   * run forever.
   */
  maxTotalTimeoutMs?: number;
  /**
   * Callback invoked whenever this server sends `notifications/progress` during
   * `tools/call`, `resources/read`, or `prompts/get`.
   *
   * Setting `onProgress` (or `resetTimeoutOnProgress: true`) attaches a
   * `_meta.progressToken` automatically via the MCP SDK. Errors thrown inside
   * `onProgress` are caught and logged at `logger.warn`.
   */
  onProgress?: McpProgressHandler;
  /**
   * Elicitation handler for `elicitation/create` requests from this server.
   *
   * Pass a bare handler function (advertises `form` mode) or an
   * {@link McpElicitationOptions} object to select `form` and/or `url` modes.
   */
  onElicit?: McpElicitationHandler | McpElicitationOptions;
  /**
   * Opt-in SEP-2549 response caching and `prior` discovery caching backed by
   * the storage configured in `configuration()`.
   */
  cache?: McpCacheOptions;
}

/** One Streamable HTTP MCP server to connect to. */
export interface McpHttpServerConfig extends McpServerBaseConfig {
  /** Optional explicit transport discriminator. */
  transport?: "http";
  /** Streamable HTTP endpoint, e.g. `https://mcp.example.com/mcp`. */
  url: string | URL;
  /** Defaults to `{ type: "none" }`. */
  auth?: McpAuth;
  command?: never;
  args?: never;
  env?: never;
  cwd?: never;
  stderr?: never;
  maxBufferSize?: never;
}

/** One local stdio MCP server spawned as a child process. */
export interface McpStdioServerConfig extends McpServerBaseConfig {
  /** Optional explicit transport discriminator. */
  transport?: "stdio";
  /** Executable to spawn. */
  command: string;
  /** Arguments passed to `command` (spawned with `shell: false`). */
  args?: readonly string[];
  /**
   * Extra environment variables merged over the SDK's safe default allowlist
   * (`getDefaultEnvironment()`). Ambient secrets in `process.env` are not
   * inherited unless explicitly passed here.
   */
  env?: Record<string, string>;
  /** Working directory for the spawned process. */
  cwd?: string;
  /**
   * How to handle child stderr.
   *
   * `"pipe"` (the default) forwards non-empty stderr lines to
   * `getConfiguration().logger.debug`. `"inherit"` writes directly to the
   * parent process's stderr; `"ignore"` discards it.
   *
   * @default "pipe"
   */
  stderr?: McpStdioStderr;
  /** Maximum read buffer size in bytes for a single JSON-RPC message (default 10 MB). */
  maxBufferSize?: number;
  url?: never;
  auth?: never;
}

/** One MCP server to connect to over Streamable HTTP or local stdio. */
export type McpServerConfig = McpHttpServerConfig | McpStdioServerConfig;
