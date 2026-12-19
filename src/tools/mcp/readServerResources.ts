import type { Logger } from "../../config/configSchema";
import { findConnectionByNamespace } from "./connection";
import { contentToText, resolveContentParsers } from "./contentParser";
import { cacheableRequestOptionsFor } from "./requestOptions";
import type { McpCacheMode } from "./types/cache";
import type { McpConnection, ServerResources } from "./types/internal";
import type {
  McpReadResourceOptions,
  McpReadResourceResult,
  McpResource,
  McpResourceTemplate,
} from "./types/resources";

function isMethodNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === -32601
  );
}

/**
 * Capability-gated paginated read of `resources/list` and
 * `resources/templates/list` for one connected MCP server.
 *
 * Servers without `capabilities.resources` receive zero RPCs. Servers returning
 * JSON-RPC `-32601` for `resources/templates/list` skip templates cleanly.
 */
export async function readServerResources(
  connection: McpConnection,
  log: Logger,
  cacheMode?: McpCacheMode,
): Promise<ServerResources> {
  connection.resourceUris.clear();
  const caps = connection.client.getServerCapabilities();
  if (caps?.resources === undefined) {
    return { resources: [], resourceTemplates: [] };
  }

  const reqOpts = cacheableRequestOptionsFor(connection.config, cacheMode);
  const namespaceProp =
    connection.config.namespace === undefined
      ? {}
      : { namespace: connection.config.namespace };

  const resources: McpResource[] = [];
  let cursor: string | undefined;
  do {
    const page = await connection.client.listResources(
      cursor ? { cursor } : undefined,
      reqOpts,
    );
    cursor = page.nextCursor;
    for (const resource of page.resources) {
      connection.resourceUris.add(resource.uri);
      resources.push({ ...resource, ...namespaceProp });
    }
  } while (cursor !== undefined);

  const resourceTemplates: McpResourceTemplate[] = [];
  let templateCursor: string | undefined;
  try {
    do {
      const page = await connection.client.listResourceTemplates(
        templateCursor ? { cursor: templateCursor } : undefined,
        reqOpts,
      );
      templateCursor = page.nextCursor;
      for (const template of page.resourceTemplates) {
        resourceTemplates.push({ ...template, ...namespaceProp });
      }
    } while (templateCursor !== undefined);
  } catch (err: unknown) {
    if (!isMethodNotFound(err)) throw err;
    log.debug(
      { namespace: connection.config.namespace },
      "[mcp] Server does not implement resources/templates/list; skipping templates",
    );
  }

  return { resources, resourceTemplates };
}

/**
 * Resolves the owning connection for `uri`, reads the resource, and parses any
 * binary resource blobs through the server's `contentParsers`.
 */
export async function readResourceFromConnections(
  connections: readonly McpConnection[],
  uri: string,
  options: McpReadResourceOptions | undefined,
  log: Logger,
): Promise<McpReadResourceResult> {
  let connection: McpConnection;

  if (options?.namespace !== undefined) {
    connection = findConnectionByNamespace(connections, options.namespace);
  } else {
    const exactMatches = connections.filter((c) => c.resourceUris.has(uri));
    if (exactMatches.length === 1) {
      connection = exactMatches[0];
    } else if (exactMatches.length > 1) {
      throw new Error(
        `Multiple MCP servers advertise resource "${uri}"; pass { namespace } to disambiguate.`,
      );
    } else {
      const resourceCapable = connections.filter(
        (c) => c.client.getServerCapabilities()?.resources !== undefined,
      );
      if (resourceCapable.length === 1) {
        connection = resourceCapable[0];
      } else if (resourceCapable.length === 0) {
        throw new Error(
          `No connected MCP server supports resources for URI "${uri}".`,
        );
      } else {
        throw new Error(
          `Multiple MCP servers support resources and none explicitly lists "${uri}"; pass { namespace } to select a server.`,
        );
      }
    }
  }

  const namespace = connection.config.namespace;
  const result = await connection.client.readResource(
    { uri },
    cacheableRequestOptionsFor(connection.config, options?.cacheMode, {
      signal: options?.signal,
      log,
      progressContext: {
        ...(namespace === undefined ? {} : { namespace }),
        operation: "resource",
        target: uri,
      },
    }),
  );

  const parsers = resolveContentParsers(connection.config.contentParsers);
  const wrappedBlocks = result.contents.map((item) => ({
    type: "resource",
    resource: item,
  }));
  const text = await contentToText(wrappedBlocks, parsers, log);

  return {
    uri,
    ...(namespace === undefined ? {} : { namespace }),
    contents: result.contents,
    text,
  };
}
