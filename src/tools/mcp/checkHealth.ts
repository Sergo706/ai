import { performance } from "node:perf_hooks";
import { findConnectionByNamespace } from "./connection";
import { requestOptionsFor } from "./requestOptions";
import type {
  McpHealthCheckOptions,
  McpHealthProbe,
  McpServerHealth,
} from "./types/health";
import type { McpConnection } from "./types/internal";

async function probeConnection(
  connection: McpConnection,
  signal: AbortSignal | undefined,
): Promise<McpServerHealth> {
  const { config, client } = connection;

  const probe: McpHealthProbe =
    client.getProtocolEra() === "modern" ? "discover" : "ping";

  const namespaceProp =
    config.namespace === undefined ? {} : { namespace: config.namespace };
  const reqOpts = requestOptionsFor(
    config,
    signal === undefined ? undefined : { signal },
  );
  const startedAt = performance.now();

  try {
    if (probe === "discover") {
      await client.discover(reqOpts);
    } else {
      await client.ping(reqOpts);
    }
    return {
      ...namespaceProp,
      ok: true,
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
      probe,
    };
  } catch (err: unknown) {
    return {
      ...namespaceProp,
      ok: false,
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
      probe,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Probes one (when `options.namespace` is set) or every connected MCP server.
 *
 * Uses `server/discover` on `2026-07-28+` connections (where `ping` was
 * removed) and `ping` on `2025-*` legacy connections.
 */
export async function checkServerHealth(
  connections: readonly McpConnection[],
  options?: McpHealthCheckOptions,
): Promise<McpServerHealth[]> {
  const targets =
    options?.namespace === undefined
      ? connections
      : [findConnectionByNamespace(connections, options.namespace)];
  return Promise.all(
    targets.map((connection) => probeConnection(connection, options?.signal)),
  );
}
