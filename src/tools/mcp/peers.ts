import type { Stream } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type {
  Transport,
  VersionNegotiationOptions,
} from "@modelcontextprotocol/client";
import type { StdioServerParameters } from "@modelcontextprotocol/client/stdio";
import type { Logger } from "../../config/configSchema";
import { loadPeer } from "../../utils/loadPeerDepend";
import type {
  McpAuth,
  McpServerConfig,
  McpStdioServerConfig,
} from "./types/config";
import type {
  HttpTransportAuthOptions,
  McpClientPeer,
  McpStdioPeer,
} from "./types/internal";

let mcpClientModule: McpClientPeer | undefined;
let mcpStdioModule: McpStdioPeer | undefined;

/** Lazily loads the `@modelcontextprotocol/client` peer dependency. */
export async function mcpClient(): Promise<McpClientPeer> {
  mcpClientModule ??= await loadPeer<McpClientPeer>(
    "@modelcontextprotocol/client",
    "MCP servers",
  );
  return mcpClientModule;
}

async function mcpStdio(): Promise<McpStdioPeer> {
  mcpStdioModule ??= await loadPeer<McpStdioPeer>(
    "@modelcontextprotocol/client/stdio",
    "stdio MCP servers",
  );
  return mcpStdioModule;
}

/** Type guard identifying a local stdio MCP server config. */
export function isStdioConfig(
  config: McpServerConfig,
): config is McpStdioServerConfig {
  return "command" in config && typeof config.command === "string";
}

/** Resolves version negotiation defaults: `"auto"` for HTTP, `"legacy"` for stdio. */
export function versionNegotiationFor(
  config: McpServerConfig,
): VersionNegotiationOptions {
  return (
    config.versionNegotiation ??
    (isStdioConfig(config) ? { mode: "legacy" } : { mode: "auto" })
  );
}

function toUrl(url: string | URL): URL {
  return typeof url === "string" ? new URL(url) : url;
}

function buildStdioParams(config: McpStdioServerConfig): StdioServerParameters {
  return {
    command: config.command,
    stderr: config.stderr ?? "pipe",
    ...(config.args === undefined ? {} : { args: [...config.args] }),
    ...(config.env === undefined ? {} : { env: config.env }),
    ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
    ...(config.maxBufferSize === undefined
      ? {}
      : { maxBufferSize: config.maxBufferSize }),
  };
}

function forwardStderr(
  stream: Stream,
  config: McpStdioServerConfig,
  log: Logger,
): void {
  const decoder = new StringDecoder("utf8");
  let remainder = "";

  const emit = (line: string): void => {
    const trimmed = line.replace(/\r$/, "");
    if (trimmed === "") return;
    log.debug(
      { namespace: config.namespace, command: config.command, stderr: trimmed },
      "[mcp] Stdio server stderr",
    );
  };

  stream.on("data", (chunk: Buffer) => {
    remainder += decoder.write(chunk);
    const lines = remainder.split("\n");
    remainder = lines.pop() ?? "";
    for (const line of lines) emit(line);
  });

  stream.on("end", () => {
    remainder += decoder.end();
    if (remainder !== "") {
      emit(remainder);
      remainder = "";
    }
  });
}

function authFor(auth: McpAuth = { type: "none" }): HttpTransportAuthOptions {
  switch (auth.type) {
    case "none":
      return {};
    case "bearer": {
      const token = auth.token;
      return {
        authProvider: {
          token: async () =>
            typeof token === "function" ? await token() : token,
        },
      };
    }
    case "headers":
      return { requestInit: { headers: auth.headers } };
    case "oauth":
      return { authProvider: auth.provider };
  }
}

/** Builds a Streamable HTTP or local stdio transport for one MCP server. */
export async function createTransport(
  config: McpServerConfig,
  clientPeer: McpClientPeer,
  log: Logger,
): Promise<Transport> {
  if (isStdioConfig(config)) {
    const { StdioClientTransport } = await mcpStdio();
    const params = buildStdioParams(config);
    const transport = new StdioClientTransport(params);
    if (params.stderr === "pipe" && transport.stderr !== null) {
      forwardStderr(transport.stderr, config, log);
    }
    return transport;
  }

  return new clientPeer.StreamableHTTPClientTransport(toUrl(config.url), {
    ...authFor(config.auth),
  });
}
