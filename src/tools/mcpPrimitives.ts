import type {
  Client,
  ClientCapabilities,
  PromptMessage,
} from "@modelcontextprotocol/client";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Logger } from "../config/configSchema";
import type {
  McpElicitationHandler,
  McpElicitationMode,
  McpElicitationOptions,
  McpGetPromptOptions,
  McpPrompt,
  McpPromptResult,
  McpReadResourceOptions,
  McpReadResourceResult,
  McpResource,
  McpResourceTemplate,
  McpServerConfig,
} from "../types/mcp";
import { contentToText, resolveContentParsers } from "./mcpContentParser";

export interface McpConnection {
  config: McpServerConfig;
  client: Client;
  resourceUris: Set<string>;
  promptNames: Set<string>;
}

interface ResolvedElicitation {
  handler: McpElicitationHandler;
  modes: readonly McpElicitationMode[];
}

export interface ServerResources {
  resources: McpResource[];
  resourceTemplates: McpResourceTemplate[];
}

export function requestOptionsFor(
  config: McpServerConfig,
  signal?: AbortSignal,
): { timeout?: number; signal?: AbortSignal } | undefined {
  if (config.requestTimeoutMs === undefined && signal === undefined) {
    return undefined;
  }
  return {
    ...(config.requestTimeoutMs === undefined
      ? {}
      : { timeout: config.requestTimeoutMs }),
    ...(signal === undefined ? {} : { signal }),
  };
}

function resolveElicitation(
  onElicit: McpElicitationHandler | McpElicitationOptions | undefined,
): ResolvedElicitation | undefined {
  if (onElicit === undefined) return undefined;
  if (typeof onElicit === "function") {
    return { handler: onElicit, modes: ["form"] };
  }
  const modes =
    onElicit.modes !== undefined && onElicit.modes.length > 0
      ? onElicit.modes
      : (["form"] as const);
  return { handler: onElicit.handler, modes };
}

export function buildElicitationCapabilities(
  onElicit: McpElicitationHandler | McpElicitationOptions | undefined,
): ClientCapabilities | undefined {
  const resolved = resolveElicitation(onElicit);
  if (resolved === undefined) return undefined;

  const hasForm = resolved.modes.includes("form");
  const hasUrl = resolved.modes.includes("url");
  return {
    elicitation: {
      ...(hasForm ? { form: {} } : {}),
      ...(hasUrl ? { url: {} } : {}),
    },
  };
}

export function registerElicitationHandler(
  client: Client,
  config: McpServerConfig,
): void {
  const resolved = resolveElicitation(config.onElicit);
  if (resolved === undefined) return;

  client.setRequestHandler("elicitation/create", async (request, ctx) => {
    return await resolved.handler(request.params, {
      ...(config.namespace === undefined
        ? {}
        : { namespace: config.namespace }),
      signal: ctx.mcpReq.signal,
    });
  });
}

function isMethodNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === -32601
  );
}

export async function readServerResources(
  connection: McpConnection,
  log: Logger,
): Promise<ServerResources> {
  connection.resourceUris.clear();
  const caps = connection.client.getServerCapabilities();
  if (caps?.resources === undefined) {
    return { resources: [], resourceTemplates: [] };
  }

  const reqOpts = requestOptionsFor(connection.config);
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

export async function readServerPrompts(
  connection: McpConnection,
): Promise<McpPrompt[]> {
  connection.promptNames.clear();
  const caps = connection.client.getServerCapabilities();
  if (caps?.prompts === undefined) {
    return [];
  }

  const reqOpts = requestOptionsFor(connection.config);
  const namespaceProp =
    connection.config.namespace === undefined
      ? {}
      : { namespace: connection.config.namespace };

  const prompts: McpPrompt[] = [];
  let cursor: string | undefined;
  do {
    const page = await connection.client.listPrompts(
      cursor ? { cursor } : undefined,
      reqOpts,
    );
    cursor = page.nextCursor;
    for (const prompt of page.prompts) {
      connection.promptNames.add(prompt.name);
      prompts.push({ ...prompt, ...namespaceProp });
    }
  } while (cursor !== undefined);

  return prompts;
}

function findConnectionByNamespace(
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

  const result = await connection.client.readResource(
    { uri },
    requestOptionsFor(connection.config, options?.signal),
  );

  const parsers = resolveContentParsers(connection.config.contentParsers);
  const wrappedBlocks = result.contents.map((item) => ({
    type: "resource",
    resource: item,
  }));
  const text = await contentToText(wrappedBlocks, parsers, log);

  return {
    uri,
    ...(connection.config.namespace === undefined
      ? {}
      : { namespace: connection.config.namespace }),
    contents: result.contents,
    text,
  };
}

async function promptMessagesToChatMessages(
  messages: readonly PromptMessage[],
  config: McpServerConfig,
  log: Logger,
): Promise<ChatCompletionMessageParam[]> {
  const parsers = resolveContentParsers(config.contentParsers);
  const converted: ChatCompletionMessageParam[] = [];

  for (const message of messages) {
    if (message.role === "user" && message.content.type === "image") {
      converted.push({
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: {
              url: `data:${message.content.mimeType};base64,${message.content.data}`,
            },
          },
        ],
      });
      continue;
    }

    const text = await contentToText([message.content], parsers, log);
    converted.push({
      role: message.role,
      content: text,
    });
  }

  return converted;
}

export async function getPromptFromConnections(
  connections: readonly McpConnection[],
  name: string,
  args: Record<string, string> | undefined,
  options: McpGetPromptOptions | undefined,
  log: Logger,
): Promise<McpPromptResult> {
  let connection: McpConnection;

  if (options?.namespace !== undefined) {
    connection = findConnectionByNamespace(connections, options.namespace);
  } else {
    const matches = connections.filter((c) => c.promptNames.has(name));
    if (matches.length === 1) {
      connection = matches[0];
    } else if (matches.length > 1) {
      throw new Error(
        `Multiple MCP servers advertise prompt "${name}"; pass { namespace } to disambiguate.`,
      );
    } else {
      throw new Error(
        `MCP prompt "${name}" was not found on any connected server.`,
      );
    }
  }

  const result = await connection.client.getPrompt(
    { name, ...(args === undefined ? {} : { arguments: args }) },
    requestOptionsFor(connection.config, options?.signal),
  );

  const chatMessages = await promptMessagesToChatMessages(
    result.messages,
    connection.config,
    log,
  );

  return {
    name,
    ...(connection.config.namespace === undefined
      ? {}
      : { namespace: connection.config.namespace }),
    ...(result.description === undefined
      ? {}
      : { description: result.description }),
    messages: result.messages,
    chatMessages,
  };
}
