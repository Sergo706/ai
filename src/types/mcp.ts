import type {
  AuthProvider,
  OAuthClientProvider,
  VersionNegotiationOptions,
} from "@modelcontextprotocol/client";
import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import type { ParseFileLimits } from "../utils/documentParser";
import type { ParseImagesOptions } from "../utils/imageTypeTob64";
import type { ParseAudioOptions } from "../utils/parseAudioFiles/parseAudioFiles";
import type { ToolSpec } from "../tools/toolRegistry";

export type McpAuth =
  | { type: "none" }
  | { type: "bearer"; token: string | (() => string | Promise<string>) }
  | { type: "headers"; headers: Record<string, string> }
  | { type: "oauth"; provider: AuthProvider | OAuthClientProvider };

/**
 * Defaults every tool from one server inherits.
 *
 * `ToolSpec` minus the fields that cannot be shared. `name` and `definitions`
 * come from the server's own tool list — one policy covers many differently-named
 * tools, so a shared name or schema would collapse them into one. `make` is
 * generated per tool, since each one calls back a different endpoint.
 *
 * What remains is the tuning that is per-server rather than per-tool: a cache
 * TTL, a call cap, a concurrency width, a stream policy and confirmation
 * gating.
 */
export type McpToolPolicy = Omit<ToolSpec, "name" | "make" | "definitions">;

/** Image content parser config. */
export type McpImageParserOptions =
  { enabled: false } | ({ enabled: true } & ParseImagesOptions);

/** Audio content parser config. */
export type McpAudioParserOptions =
  { enabled: false } | ({ enabled: true } & ParseAudioOptions);

/** Resource blob/document parser config. */
export type McpDocumentParserOptions =
  { enabled: false } | ({ enabled: true } & ParseFileLimits);

/**
 * Parsing for binary tool-result content blocks.
 *
 * Text blocks, text resources and resource links are always kept. Binary blocks
 * go through the matching parser before the result reaches the model. Tool
 * results are a text channel, so parsed binaries are folded into the result
 * text: documents and text blobs as `<file>`, audio as `<video_transcript>`,
 * and images as an `<image>` marker carrying the detected MIME type and size.
 *
 * A parser that fails, or that would need an unconfigured dependency, logs a
 * warning and skips that block. It never fails the tool call.
 */
export interface McpContentParserOptions {
  /**
   * Master switch for binary content parsing.
   *
   * Set `false` to keep only text blocks and drop every binary block, as
   * earlier releases did.
   *
   * @default true
   */
  enabled?: boolean;
  /** Image blocks. Defaults to enabled with parser defaults. */
  images?: McpImageParserOptions;
  /** Audio blocks. Defaults to enabled with parser defaults. */
  audio?: McpAudioParserOptions;
  /** Resource blobs containing documents or text. Defaults to enabled. */
  documents?: McpDocumentParserOptions;
}

/** How a stdio MCP child process's stderr stream is handled. */
export type McpStdioStderr = "pipe" | "inherit" | "ignore";

/** Fields shared by every MCP server transport configuration. */
export interface McpServerBaseConfig {
  /**
   * Prefix applied to every tool name this server exposes.
   */
  namespace?: string;
  /**
   * Which of the server's tools to drop.
   *
   * Array form drops the listed names; function form is called with the name
   * and drops the tool when it returns `true`. Both match the *server's* name,
   * before the namespace prefix is applied, because that is the name the
   * operator sees in the server's own documentation.
   */
  exclude?: readonly string[] | ((toolName: string) => boolean);
  /** Handshake identity. Defaults to this package's name. */
  clientInfo?: { name: string; version: string };
  /**
   * Applied to every tool this server exposes.
   *
   * Carried on the server rather than on each resulting tool because the caller
   * never writes those tools — they arrive from `listTools()`. Without this
   * there would be no place to say "cache this server's reads for an hour" or
   * "only two of these may run at once".
   */
  policy?: McpToolPolicy;
  /**
   * Parser config for binary tool-result content blocks.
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
  /** Executable to spawn */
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

/** The result of connecting to one or more servers. */
export interface McpToolset {
  /**
   * OpenAI function definitions, ready to spread into `tools` next to native
   * ones.
   *
   * Mutated in place by `refresh()`, so a caller that spread it once does not
   * have to re-read the field to see updated tools.
   */
  definitions: ChatCompletionFunctionTool[];
  /**
   * One executable spec per advertised tool, calling the server back.
   *
   * Already carries the server's `policy`, so passing them to the agent is all
   * that is needed for caching, call caps and concurrency. Mutated in place by
   * `refresh()`, like `definitions`.
   */
  specs: ToolSpec[];
  /** Re-reads every server's tool list and rewrites both arrays in place. */
  refresh: () => Promise<void>;
  /** Closes every connection. Safe to call more than once. */
  close: () => Promise<void>;
}
