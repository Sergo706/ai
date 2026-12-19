import type { PromptMessage } from "@modelcontextprotocol/client";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { Logger } from "../../config/configSchema";
import { findConnectionByNamespace } from "./connection";
import { contentToText, resolveContentParsers } from "./contentParser";
import {
  cacheableRequestOptionsFor,
  requestOptionsFor,
} from "./requestOptions";
import type { McpCacheMode } from "./types/cache";
import type { McpServerConfig } from "./types/config";
import type { McpConnection } from "./types/internal";
import type {
  McpGetPromptOptions,
  McpPrompt,
  McpPromptResult,
} from "./types/prompts";

/**
 * Capability-gated paginated read of `prompts/list` for one connected MCP
 * server. Servers without `capabilities.prompts` receive zero RPCs.
 */
export async function readServerPrompts(
  connection: McpConnection,
  cacheMode?: McpCacheMode,
): Promise<McpPrompt[]> {
  connection.promptNames.clear();
  const caps = connection.client.getServerCapabilities();
  if (caps?.prompts === undefined) {
    return [];
  }

  const reqOpts = cacheableRequestOptionsFor(connection.config, cacheMode);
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

/**
 * Resolves the owning connection for prompt `name`, fetches it via
 * `prompts/get`, and returns both raw MCP `messages` and OpenAI `chatMessages`.
 */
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

  const namespace = connection.config.namespace;
  const result = await connection.client.getPrompt(
    { name, ...(args === undefined ? {} : { arguments: args }) },
    requestOptionsFor(connection.config, {
      signal: options?.signal,
      log,
      progressContext: {
        ...(namespace === undefined ? {} : { namespace }),
        operation: "prompt",
        target: name,
      },
    }),
  );

  const chatMessages = await promptMessagesToChatMessages(
    result.messages,
    connection.config,
    log,
  );

  return {
    name,
    ...(namespace === undefined ? {} : { namespace }),
    ...(result.description === undefined
      ? {}
      : { description: result.description }),
    messages: result.messages,
    chatMessages,
  };
}
