import type {
  ListResourceTemplatesResult,
  ReadResourceResult,
  Resource,
} from "@modelcontextprotocol/client";
import type { McpCacheMode } from "./cache";

/** One MCP resource entry discovered via `resources/list`. */
export type McpResource = Resource & {
  /** Namespace of the server that advertised this resource, if configured. */
  namespace?: string;
};

/** One MCP resource URI template discovered via `resources/templates/list`. */
export type McpResourceTemplate =
  ListResourceTemplatesResult["resourceTemplates"][number] & {
    /** Namespace of the server that advertised this template, if configured. */
    namespace?: string;
  };

/** Options for `McpToolset.readResource()`. */
export interface McpReadResourceOptions {
  /** Disambiguate which MCP server owns the URI when multiple servers exist. */
  namespace?: string;
  /** Cancel the in-flight `resources/read` request. */
  signal?: AbortSignal;
  /**
   * Override SEP-2549 cache handling for this read.
   *
   * @default "use"
   */
  cacheMode?: McpCacheMode;
}

/** Result of reading one MCP resource via `McpToolset.readResource()`. */
export interface McpReadResourceResult {
  /** URI that was read. */
  uri: string;
  /** Namespace of the server that served the resource, if configured. */
  namespace?: string;
  /** Raw MCP `resources/read` content items. */
  contents: ReadResourceResult["contents"];
  /** Parsed text representation (binary blobs converted via `contentParsers`). */
  text: string;
}
