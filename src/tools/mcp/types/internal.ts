import type {
  AuthProvider,
  CacheScope,
  Client,
  OAuthClientProvider,
} from "@modelcontextprotocol/client";
import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import type { Logger } from "../../../config/configSchema";
import type { ParseFileLimits } from "../../../utils/documentParser";
import type { ParseImagesOptions } from "../../../utils/imageTypeTob64";
import type { ParseAudioOptions } from "../../../utils/parseAudioFiles/parseAudioFiles";
import type { ToolSpec } from "../../toolRegistry";
import type { McpServerInfo } from "./cache";
import type { McpServerConfig } from "./config";
import type { McpElicitationHandler, McpElicitationMode } from "./elicitation";
import type { McpProgressContext, McpServerInstruction } from "./observability";
import type { McpResource, McpResourceTemplate } from "./resources";

/** Lazy-loaded `@modelcontextprotocol/client` module type. */
export type McpClientPeer = typeof import("@modelcontextprotocol/client");

/** Lazy-loaded `@modelcontextprotocol/client/stdio` module type. */
export type McpStdioPeer = typeof import("@modelcontextprotocol/client/stdio");

/** Active MCP client connection and cached lookup sets for one server. */
export interface McpConnection {
  config: McpServerConfig;
  client: Client;
  resourceUris: Set<string>;
  promptNames: Set<string>;
  usedModernPrior?: boolean;
}

/** Normalized elicitation callback and advertised modes. */
export interface ResolvedElicitation {
  handler: McpElicitationHandler;
  modes: readonly McpElicitationMode[];
}

/** Normalized binary content parser options (null disables that parser kind). */
export interface ResolvedMcpContentParsers {
  images: ParseImagesOptions | null;
  audio: ParseAudioOptions | null;
  documents: ParseFileLimits | null;
}

/** Tools collected from one MCP server. */
export interface ServerTools {
  definitions: ChatCompletionFunctionTool[];
  specs: ToolSpec[];
}

/** Resources and templates collected from one MCP server. */
export interface ServerResources {
  resources: McpResource[];
  resourceTemplates: McpResourceTemplate[];
}

/** Auth/header options passed to `StreamableHTTPClientTransport`. */
export interface HttpTransportAuthOptions {
  authProvider?: AuthProvider | OAuthClientProvider;
  requestInit?: RequestInit;
}

/** Inputs used to construct per-RPC MCP `RequestOptions`. */
export interface McpRequestOptionsInput {
  signal?: AbortSignal;
  progressContext?: McpProgressContext;
  log?: Logger;
}

/** JSON envelope persisted in Redis for one `ResponseCacheStore` entry. */
export interface StoredMcpCacheEntry {
  value: string;
  stamp: number;
  expiresAt?: number;
  scope?: CacheScope;
}

/** Normalized TTL settings for cached `prior` discovery verdicts. */
export interface ResolvedPriorDiscoveryOptions {
  modernTtlMs?: number;
  legacyTtlMs: number;
}

/** Outcome of connecting a single MCP server during toolset initialization. */
export interface ConnectedMcpServer {
  connection: McpConnection;
  info: McpServerInfo;
  instruction?: McpServerInstruction;
}
