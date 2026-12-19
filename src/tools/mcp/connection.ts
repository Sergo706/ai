import type { McpConnection } from "./types/internal";

/** Returns the active connection matching `namespace`, or throws */
export function findConnectionByNamespace(
  connections: readonly McpConnection[],
  namespace: string,
): McpConnection {
  const match = connections.find((c) => c.config.namespace === namespace);
  if (!match) {
    throw new Error(
      `No connected MCP server matches namespace "${namespace}".`,
    );
  }
  return match;
}
