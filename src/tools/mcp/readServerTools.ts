import type { Client } from "@modelcontextprotocol/client";
import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import type { Logger } from "../../config/configSchema";
import { toolError } from "../execution/protocol";
import type { ToolSpec } from "../toolRegistry";
import { contentToText, resolveContentParsers } from "./contentParser";
import {
  cacheableRequestOptionsFor,
  requestOptionsFor,
} from "./requestOptions";
import type { McpCacheMode } from "./types/cache";
import type { McpServerConfig } from "./types/config";
import type { ServerTools } from "./types/internal";

const MAX_NAME_LENGTH = 64;
const UNSAFE_NAME_CHAR = /[^a-zA-Z0-9_-]/g;

function isIncluded(config: McpServerConfig, toolName: string): boolean {
  const exclude = config.exclude;
  if (exclude === undefined) return true;
  if (typeof exclude === "function") return !exclude(toolName);
  return !exclude.includes(toolName);
}

function functionName(config: McpServerConfig, toolName: string): string {
  const cleanTool = toolName.replace(UNSAFE_NAME_CHAR, "_");
  if (config.namespace === undefined || config.namespace === "") {
    return cleanTool.slice(0, MAX_NAME_LENGTH);
  }
  const cleanNamespace = config.namespace.replace(UNSAFE_NAME_CHAR, "_");
  return `${cleanNamespace}__${cleanTool}`.slice(0, MAX_NAME_LENGTH);
}

/**
 * Paginates `tools/list` on one MCP server and converts each included tool into
 * an OpenAI function definition and a runnable `ToolSpec`.
 */
export async function readServerTools(
  config: McpServerConfig,
  client: Client,
  log: Logger,
  cacheMode?: McpCacheMode,
): Promise<ServerTools> {
  const definitions: ChatCompletionFunctionTool[] = [];
  const specs: ToolSpec[] = [];
  const parsers = resolveContentParsers(config.contentParsers);
  const reqOpts = cacheableRequestOptionsFor(config, cacheMode);
  let cursor: string | undefined;

  do {
    const page = await client.listTools(
      cursor ? { cursor } : undefined,
      reqOpts,
    );
    cursor = page.nextCursor;

    for (const tool of page.tools) {
      if (!isIncluded(config, tool.name)) continue;

      const definition: ChatCompletionFunctionTool = {
        type: "function",
        function: {
          name: functionName(config, tool.name),
          description:
            tool.description ?? `${config.namespace ?? "mcp"}: ${tool.name}`,
          parameters: tool.inputSchema,
        },
      };

      definitions.push(definition);
      specs.push({
        name: definition.function.name,
        definitions: definition,
        ...config.policy,
        make: () => async (args, context) => {
          try {
            const result = await client.callTool(
              { name: tool.name, arguments: args },
              {
                ...requestOptionsFor(config, {
                  signal: context.signal,
                  log,
                  progressContext: {
                    ...(config.namespace === undefined
                      ? {}
                      : { namespace: config.namespace }),
                    operation: "tool",
                    target: tool.name,
                    toolCallId: context.toolCallId,
                  },
                }),
                toolDefinition: tool,
              },
            );

            const text = await contentToText(
              result.content,
              result.isError === true ? null : parsers,
              log,
            );

            if (result.isError === true) {
              return toolError(
                "MCP_TOOL_ERROR",
                text === "" ? "The MCP tool reported an error." : text,
              );
            }

            const hasNonTextContent = result.content.some(
              (block) => block.type !== "text",
            );
            return result.structuredContent === undefined || hasNonTextContent
              ? text
              : result.structuredContent;
          } catch (err: unknown) {
            return toolError(
              "MCP_CALL_FAILED",
              err instanceof Error ? err.message : String(err),
            );
          }
        },
      });
    }
  } while (cursor !== undefined);

  return { definitions, specs };
}
