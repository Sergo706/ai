import type {
  Client,
  ClientOptions,
  ConnectOptions,
  ResponseCacheStore,
} from "@modelcontextprotocol/client";
import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import { getConfiguration } from "../../config/config";
import type { Logger } from "../../config/configSchema";
import type { ToolSpec } from "../toolRegistry";
import { checkServerHealth } from "./checkHealth";
import {
  buildElicitationCapabilities,
  registerElicitationHandler,
} from "./elicitation";
import {
  createTransport,
  isStdioConfig,
  mcpClient,
  versionNegotiationFor,
} from "./peers";
import {
  clearPriorDiscovery,
  readPriorDiscovery,
  resolvePriorDiscoveryOptions,
  writePriorDiscovery,
} from "./priorDiscovery";
import {
  getPromptFromConnections,
  readServerPrompts,
} from "./readServerPrompts";
import {
  readResourceFromConnections,
  readServerResources,
} from "./readServerResources";
import { readServerTools } from "./readServerTools";
import { requestOptionsFor } from "./requestOptions";
import { resolveResponseCacheStore } from "./responseCache";
import type { McpCacheMode, McpServerInfo } from "./types/cache";
import type { McpServerConfig } from "./types/config";
import type {
  ConnectedMcpServer,
  McpClientPeer,
  McpConnection,
} from "./types/internal";
import type { McpServerInstruction } from "./types/observability";
import type { McpPrompt } from "./types/prompts";
import type { McpResource, McpResourceTemplate } from "./types/resources";
import type { McpToolset } from "./types/toolset";

const DEFAULT_CLIENT_INFO = { name: "ai", version: "1.0.0" };

function emptyToolset(): McpToolset {
  return {
    definitions: [],
    specs: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    instructions: [],
    servers: [],
    readResource: (uri) =>
      Promise.reject(
        new Error(
          `No connected MCP server supports resources for URI "${uri}".`,
        ),
      ),
    getPrompt: (name) =>
      Promise.reject(
        new Error(
          `MCP prompt "${name}" was not found on any connected server.`,
        ),
      ),
    checkHealth: (options) => checkServerHealth([], options),
    refresh: async () => {
      /* empty */
    },
    close: async () => {
      /* empty */
    },
  };
}

function buildClientOptions(
  config: McpServerConfig,
  responseCacheStore: ResponseCacheStore | undefined,
): ClientOptions {
  const capabilities = buildElicitationCapabilities(config.onElicit);
  const partition = config.cache?.partition;
  const defaultCacheTtlMs = config.cache?.defaultTtlMs;
  return {
    versionNegotiation: versionNegotiationFor(config),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(responseCacheStore === undefined ? {} : { responseCacheStore }),
    ...(partition === undefined ? {} : { cachePartition: partition }),
    ...(defaultCacheTtlMs === undefined ? {} : { defaultCacheTtlMs }),
  };
}

function buildServerInfo(
  config: McpServerConfig,
  client: Client,
): McpServerInfo {
  const era = client.getProtocolEra();
  const protocolVersion = client.getNegotiatedProtocolVersion();
  const serverInfo = client.getServerVersion();
  const discover = client.getDiscoverResult();
  return {
    ...(config.namespace === undefined ? {} : { namespace: config.namespace }),
    ...(era === undefined ? {} : { era }),
    ...(protocolVersion === undefined ? {} : { protocolVersion }),
    ...(serverInfo === undefined ? {} : { serverInfo }),
    ...(discover === undefined ? {} : { discover }),
  };
}

function buildServerInstruction(
  config: McpServerConfig,
  client: Client,
): McpServerInstruction | undefined {
  const serverInstructions = client.getInstructions();
  if (serverInstructions === undefined || serverInstructions.trim() === "") {
    return undefined;
  }
  return {
    ...(config.namespace === undefined ? {} : { namespace: config.namespace }),
    instructions: serverInstructions,
  };
}

function attachClientListeners(
  client: Client,
  config: McpServerConfig,
  hasSharedCache: boolean,
  log: Logger,
  isClosing: () => boolean,
): void {
  if (isStdioConfig(config)) {
    client.onerror = (err) => {
      log.warn(
        { err, namespace: config.namespace, command: config.command },
        "[mcp] Stdio transport error",
      );
    };
    client.onclose = () => {
      if (isClosing()) return;
      log.warn(
        { namespace: config.namespace, command: config.command },
        "[mcp] Stdio server connection closed unexpectedly",
      );
    };
    return;
  }

  if (hasSharedCache) {
    client.onerror = (err) => {
      log.warn({ err, namespace: config.namespace }, "[mcp] Client error");
    };
  }
}

async function openAndConnect(
  config: McpServerConfig,
  clientPeer: McpClientPeer,
  responseCacheStore: ResponseCacheStore | undefined,
  log: Logger,
  setPending: (client: Client | undefined) => void,
  connectOptions: ConnectOptions | undefined,
): Promise<Client> {
  const client = new clientPeer.Client(
    config.clientInfo ?? DEFAULT_CLIENT_INFO,
    buildClientOptions(config, responseCacheStore),
  );
  registerElicitationHandler(client, config);
  setPending(client);
  const transport = await createTransport(config, clientPeer, log);
  await client.connect(transport, connectOptions);
  return client;
}

async function connectServer(
  config: McpServerConfig,
  clientPeer: McpClientPeer,
  log: Logger,
  isClosing: () => boolean,
  setPending: (client: Client | undefined) => void,
  closePending: () => Promise<void>,
  allowPrior: boolean,
): Promise<ConnectedMcpServer> {
  const responseCacheStore = resolveResponseCacheStore(config, clientPeer);
  const priorOptions = resolvePriorDiscoveryOptions(config);
  const baseConnectOptions = requestOptionsFor(config);

  let usedPrior =
    allowPrior && priorOptions !== undefined
      ? await readPriorDiscovery(config, log)
      : undefined;

  let client: Client;
  try {
    const connectOptions: ConnectOptions | undefined =
      usedPrior === undefined
        ? baseConnectOptions
        : { ...baseConnectOptions, prior: usedPrior };
    client = await openAndConnect(
      config,
      clientPeer,
      responseCacheStore,
      log,
      setPending,
      connectOptions,
    );
  } catch (err: unknown) {
    if (usedPrior === undefined) throw err;
    log.warn(
      { err, namespace: config.namespace },
      "[mcp] Connect with cached prior discovery failed; retrying without prior",
    );
    await closePending();
    await clearPriorDiscovery(config);
    usedPrior = undefined;
    client = await openAndConnect(
      config,
      clientPeer,
      responseCacheStore,
      log,
      setPending,
      baseConnectOptions,
    );
  }

  attachClientListeners(
    client,
    config,
    responseCacheStore !== undefined,
    log,
    isClosing,
  );

  if (usedPrior === undefined && priorOptions !== undefined) {
    await writePriorDiscovery(config, client, priorOptions);
  }

  setPending(undefined);
  const instruction = buildServerInstruction(config, client);
  return {
    connection: {
      config,
      client,
      resourceUris: new Set(),
      promptNames: new Set(),
      ...(usedPrior?.kind === "modern" ? { usedModernPrior: true } : {}),
    },
    info: buildServerInfo(config, client),
    ...(instruction === undefined ? {} : { instruction }),
  };
}

/**
 * Connect to one or more MCP servers and expose their tools, resources,
 * prompts, handshake instructions, and negotiated protocol metadata.
 *
 * Each server tool becomes an OpenAI function definition and a `ToolSpec`
 * backed by the live connection. All catalog arrays are replaced in place by
 * `refresh()` and cleared by `close()`.
 *
 * @param configs - Servers to connect to over Streamable HTTP or local stdio.
 * An empty list resolves to an empty toolset with no connections.
 * @returns Definitions, callable specs, resources, templates, prompts,
 * instructions, server metadata, `readResource()`, `getPrompt()`,
 * `checkHealth()`, `refresh()`, and `close()`.
 * @throws If a server cannot be connected, after closing any already open.
 */
export async function createMcpToolset(
  configs: readonly McpServerConfig[],
): Promise<McpToolset> {
  if (configs.length === 0) {
    return emptyToolset();
  }

  const log = getConfiguration().logger;
  const connections: McpConnection[] = [];
  const definitions: ChatCompletionFunctionTool[] = [];
  const specs: ToolSpec[] = [];
  const resources: McpResource[] = [];
  const resourceTemplates: McpResourceTemplate[] = [];
  const prompts: McpPrompt[] = [];
  const instructions: McpServerInstruction[] = [];
  const connectionInstructions: (McpServerInstruction | undefined)[] = [];
  const servers: McpServerInfo[] = [];

  const syncInstructions = (): void => {
    instructions.length = 0;
    for (const entry of connectionInstructions) {
      if (entry !== undefined) instructions.push(entry);
    }
  };

  let closing = false;
  let pendingClient: Client | undefined;

  const setPending = (client: Client | undefined): void => {
    pendingClient = client;
  };

  const closePending = async (): Promise<void> => {
    const current = pendingClient;
    pendingClient = undefined;
    await current?.close().catch(() => undefined);
  };

  const readConnectionCatalog = async (
    connection: McpConnection,
    cacheMode: McpCacheMode | undefined,
  ) => {
    const tools = await readServerTools(
      connection.config,
      connection.client,
      log,
      cacheMode,
    );
    const serverResources = await readServerResources(
      connection,
      log,
      cacheMode,
    );
    const serverPrompts = await readServerPrompts(connection, cacheMode);
    return { tools, serverResources, serverPrompts };
  };

  const loadConnectionWithRetry = async (
    index: number,
    cacheMode: McpCacheMode | undefined,
    retryPeer: McpClientPeer | undefined,
  ) => {
    const connection = connections[index];
    try {
      return await readConnectionCatalog(connection, cacheMode);
    } catch (err: unknown) {
      if (retryPeer === undefined || connection.usedModernPrior !== true) {
        throw err;
      }
      log.warn(
        { err, namespace: connection.config.namespace },
        "[mcp] First catalog read with cached modern discovery failed; retrying without prior",
      );
      connection.client.onclose = undefined;
      await connection.client.close().catch(() => undefined);
      await clearPriorDiscovery(connection.config);
      const fresh = await connectServer(
        connection.config,
        retryPeer,
        log,
        () => closing,
        setPending,
        closePending,
        false,
      );
      connections[index] = fresh.connection;
      servers[index] = fresh.info;
      connectionInstructions[index] = fresh.instruction;
      syncInstructions();
      return readConnectionCatalog(fresh.connection, cacheMode);
    }
  };

  const loadAll = async (
    cacheMode?: McpCacheMode,
    retryPeer?: McpClientPeer,
  ): Promise<void> => {
    const collectedDefinitions: ChatCompletionFunctionTool[] = [];
    const collectedSpecs: ToolSpec[] = [];
    const collectedResources: McpResource[] = [];
    const collectedTemplates: McpResourceTemplate[] = [];
    const collectedPrompts: McpPrompt[] = [];

    for (let index = 0; index < connections.length; index += 1) {
      const catalog = await loadConnectionWithRetry(
        index,
        cacheMode,
        retryPeer,
      );

      log.debug(
        {
          namespace: connections[index].config.namespace,
          count: catalog.tools.definitions.length,
        },
        "[mcp] Read server tool list",
      );
      collectedDefinitions.push(...catalog.tools.definitions);
      collectedSpecs.push(...catalog.tools.specs);
      collectedResources.push(...catalog.serverResources.resources);
      collectedTemplates.push(...catalog.serverResources.resourceTemplates);
      collectedPrompts.push(...catalog.serverPrompts);
    }

    // Replaced in place so callers holding the arrays keep observing updates.
    definitions.length = 0;
    definitions.push(...collectedDefinitions);
    specs.length = 0;
    specs.push(...collectedSpecs);
    resources.length = 0;
    resources.push(...collectedResources);
    resourceTemplates.length = 0;
    resourceTemplates.push(...collectedTemplates);
    prompts.length = 0;
    prompts.push(...collectedPrompts);
  };

  try {
    const clientPeer = await mcpClient();
    for (const config of configs) {
      const connected = await connectServer(
        config,
        clientPeer,
        log,
        () => closing,
        setPending,
        closePending,
        true,
      );
      connections.push(connected.connection);
      servers.push(connected.info);
      connectionInstructions.push(connected.instruction);
    }
    syncInstructions();

    await loadAll(undefined, clientPeer);
  } catch (err) {
    closing = true;
    const toClose = pendingClient
      ? [...connections.map(({ client }) => client), pendingClient]
      : connections.map(({ client }) => client);
    await Promise.allSettled(toClose.map((client) => client.close()));
    log.error({ err }, "[mcp] Failed to connect to an MCP server");
    throw err;
  }

  return {
    definitions,
    specs,
    resources,
    resourceTemplates,
    prompts,
    instructions,
    servers,
    readResource: (uri, options) =>
      readResourceFromConnections(connections, uri, options, log),
    getPrompt: (name, args, options) =>
      getPromptFromConnections(connections, name, args, options, log),
    checkHealth: (options) => checkServerHealth(connections, options),
    refresh: () => loadAll("refresh"),
    close: async () => {
      closing = true;
      await Promise.allSettled(connections.map(({ client }) => client.close()));
      connections.length = 0;
      definitions.length = 0;
      specs.length = 0;
      resources.length = 0;
      resourceTemplates.length = 0;
      prompts.length = 0;
      instructions.length = 0;
      connectionInstructions.length = 0;
      servers.length = 0;
    },
  };
}
