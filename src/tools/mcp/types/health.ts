/** Wire RPC used to probe one connected MCP server's liveness. */
export type McpHealthProbe = "discover" | "ping";

/** Options for `McpToolset.checkHealth()`. */
export interface McpHealthCheckOptions {
  /** Check only the connected server matching this namespace. */
  namespace?: string;
  /** Cancel in-flight health-check requests. */
  signal?: AbortSignal;
}

/** Health-check result for one connected MCP server. */
export interface McpServerHealth {
  /** Namespace of the checked server, if configured. */
  namespace?: string;
  /** Whether the server answered the probe without error. */
  ok: boolean;
  /** Round-trip elapsed time in milliseconds. */
  latencyMs: number;
  /** `"discover"` for `2026-07-28+` servers; `"ping"` for `2025-*` legacy servers. */
  probe: McpHealthProbe;
  /** Error message when `ok` is `false`. */
  error?: string;
}
