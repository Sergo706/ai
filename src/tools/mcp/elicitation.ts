import type { Client, ClientCapabilities } from "@modelcontextprotocol/client";
import type { McpServerConfig } from "./types/config";
import type {
  McpElicitationHandler,
  McpElicitationOptions,
} from "./types/elicitation";
import type { ResolvedElicitation } from "./types/internal";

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

/** Builds MCP `capabilities.elicitation` when `onElicit` is configured. */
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

/** Registers the `elicitation/create` request handler on `client` when enabled. */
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
