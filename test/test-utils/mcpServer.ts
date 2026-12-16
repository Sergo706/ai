import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const PROTOCOL_VERSION = "2025-06-18";

export interface McpToolFixture {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** Returned as the text content of the tool result when called. */
  result?: string;
  /** Raw MCP content blocks to return instead of a single text block. */
  content?: readonly Record<string, unknown>[];
  /** Returned as `structuredContent` when called. */
  structured?: unknown;
  /** Sets `isError` on the result. */
  isError?: boolean;
}

export interface McpResourceFixture {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceTemplateFixture {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpPromptFixture {
  name: string;
  description?: string;
  arguments?: readonly {
    name: string;
    description?: string;
    required?: boolean;
  }[];
}

export interface McpPromptResultFixture {
  description?: string;
  messages: readonly Record<string, unknown>[];
}

export interface McpServerOptions {
  /** Tools the server advertises, in order. */
  tools: readonly McpToolFixture[];
  /** Resources advertised via `resources/list`. Advertises `capabilities.resources` when provided. */
  resources?: readonly McpResourceFixture[];
  /** Resource templates advertised via `resources/templates/list`. */
  resourceTemplates?: readonly McpResourceTemplateFixture[];
  /** Map of resource URI to `resources/read` `contents` blocks. */
  resourceContents?: Record<string, readonly Record<string, unknown>[]>;
  /** Return `-32601` for `resources/templates/list` to test graceful fallback. */
  omitResourceTemplatesMethod?: boolean;
  /** Return a custom JSON-RPC error for `resources/templates/list`. */
  failResourceTemplatesWith?: { code: number; message: string };
  /** Prompts advertised via `prompts/list`. Advertises `capabilities.prompts` when provided. */
  prompts?: readonly McpPromptFixture[];
  /** Map of prompt name to `prompts/get` payload. Supports `{{arg}}` text interpolation. */
  promptResults?: Record<string, McpPromptResultFixture>;
  /** How many items per paginated list page. Omit for a single unpaged reply. */
  pageSize?: number;
  /** Require this exact bearer token, or `undefined` to accept anything. */
  bearer?: string;
  /** Require these exact headers, or `undefined` to accept anything. */
  headers?: Record<string, string>;
  /** Reply 500 to every request, to exercise the connect-failure path. */
  failWith?: number;
  /** Reply with this status to `tools/call` only, to exercise the call-failure path. */
  callFailWith?: number;
  /** Delay `tools/call` responses by this many milliseconds. */
  callDelayMs?: number;
  /** Omit `mcp-session-id` from the initialize reply. */
  sessionless?: boolean;
}

export interface McpServerHandle {
  url: string;
  /** Every JSON-RPC method the client sent, in order. */
  methods: string[];
  /** Every request body the client sent, in order. */
  bodies: Record<string, unknown>[];
  /** Authorization and custom headers seen, per request. */
  seenHeaders: Record<string, string | undefined>[];
  /** Sockets refused by the lifetime cap, if the caller set one. */
  close: () => Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc: string;
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function paginate<T>(
  items: readonly T[],
  pageSize: number | undefined,
  cursor: string | undefined,
): { page: T[]; nextCursor: string | undefined } {
  const size = pageSize ?? items.length;
  const start = cursor === undefined ? 0 : Number(cursor);
  const page = items.slice(start, start + size);
  const next = start + size;
  return {
    page,
    nextCursor: next < items.length ? String(next) : undefined,
  };
}

function interpolatePromptMessages(
  messages: readonly Record<string, unknown>[],
  args: Record<string, unknown> | undefined,
): Record<string, unknown>[] {
  if (!args) return [...messages];
  return messages.map((msg) => {
    const content = msg.content;
    if (
      content !== null &&
      typeof content === "object" &&
      "text" in content &&
      typeof (content as { text?: unknown }).text === "string"
    ) {
      let text = (content as { text: string }).text;
      for (const [key, value] of Object.entries(args)) {
        text = text.replaceAll(`{{${key}}}`, String(value));
      }
      return {
        ...msg,
        content: { ...(content as Record<string, unknown>), text },
      };
    }
    return msg;
  });
}

function reply(
  res: import("node:http").ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

/**
 * Starts the fixture on an ephemeral port and returns its URL plus a log.
 */
export async function startMcpServer(
  options: McpServerOptions,
): Promise<McpServerHandle> {
  const methods: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const seenHeaders: Record<string, string | undefined>[] = [];

  const server: Server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      seenHeaders.push({
        authorization: req.headers.authorization,
        "x-custom": req.headers["x-custom"] as string | undefined,
      });

      if (options.failWith !== undefined) {
        res.writeHead(options.failWith, { "content-type": "text/plain" });
        res.end("nope");
        return;
      }

      if (req.method === "DELETE") {
        res.writeHead(200).end();
        return;
      }

      if (options.bearer !== undefined) {
        if (req.headers.authorization !== `Bearer ${options.bearer}`) {
          res
            .writeHead(401, { "content-type": "text/plain" })
            .end("unauthorized");
          return;
        }
      }

      if (options.headers !== undefined) {
        for (const [name, value] of Object.entries(options.headers)) {
          if (req.headers[name.toLowerCase()] !== value) {
            res
              .writeHead(403, { "content-type": "text/plain" })
              .end("forbidden");
            return;
          }
        }
      }

      if (raw === "") {
        res.writeHead(202).end();
        return;
      }

      const message = JSON.parse(raw) as JsonRpcRequest | JsonRpcRequest[];
      const requests = Array.isArray(message) ? message : [message];

      for (const request of requests) {
        bodies.push(request as unknown as Record<string, unknown>);
        methods.push(request.method);

        if (request.id === undefined) {
          // A notification: acknowledge with 202, as the spec requires.
          continue;
        }

        if (request.method === "initialize") {
          const hasResources =
            options.resources !== undefined ||
            options.resourceTemplates !== undefined;
          const hasPrompts = options.prompts !== undefined;

          reply(
            res,
            200,
            {
              jsonrpc: "2.0",
              id: request.id,
              result: {
                protocolVersion: PROTOCOL_VERSION,
                capabilities: {
                  tools: { listChanged: false },
                  ...(hasResources ? { resources: {} } : {}),
                  ...(hasPrompts ? { prompts: {} } : {}),
                },
                serverInfo: { name: "fixture", version: "0.0.1" },
              },
            },
            options.sessionless === true
              ? {}
              : { "mcp-session-id": "fixture-session" },
          );
          return;
        }

        if (request.method === "tools/list") {
          const { page, nextCursor } = paginate(
            options.tools,
            options.pageSize,
            request.params?.cursor as string | undefined,
          );

          reply(res, 200, {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              tools: page.map((tool) => ({
                name: tool.name,
                description: tool.description,
                inputSchema: tool.inputSchema ?? {
                  type: "object",
                  properties: {},
                },
              })),
              nextCursor,
            },
          });
          return;
        }

        if (request.method === "resources/list") {
          const { page, nextCursor } = paginate(
            options.resources ?? [],
            options.pageSize,
            request.params?.cursor as string | undefined,
          );

          reply(res, 200, {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              resources: page,
              nextCursor,
            },
          });
          return;
        }

        if (request.method === "resources/templates/list") {
          if (options.omitResourceTemplatesMethod === true) {
            reply(res, 200, {
              jsonrpc: "2.0",
              id: request.id,
              error: {
                code: -32601,
                message: "Method not found: resources/templates/list",
              },
            });
            return;
          }
          if (options.failResourceTemplatesWith !== undefined) {
            reply(res, 200, {
              jsonrpc: "2.0",
              id: request.id,
              error: options.failResourceTemplatesWith,
            });
            return;
          }

          const { page, nextCursor } = paginate(
            options.resourceTemplates ?? [],
            options.pageSize,
            request.params?.cursor as string | undefined,
          );

          reply(res, 200, {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              resourceTemplates: page,
              nextCursor,
            },
          });
          return;
        }

        if (request.method === "resources/read") {
          const uri = request.params?.uri as string;
          const contents = options.resourceContents?.[uri];
          if (contents === undefined) {
            reply(res, 200, {
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32002, message: `Resource not found: ${uri}` },
            });
            return;
          }

          reply(res, 200, {
            jsonrpc: "2.0",
            id: request.id,
            result: { contents },
          });
          return;
        }

        if (request.method === "prompts/list") {
          const { page, nextCursor } = paginate(
            options.prompts ?? [],
            options.pageSize,
            request.params?.cursor as string | undefined,
          );

          reply(res, 200, {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              prompts: page,
              nextCursor,
            },
          });
          return;
        }

        if (request.method === "prompts/get") {
          const name = request.params?.name as string;
          const args = request.params?.arguments as
            Record<string, unknown> | undefined;
          const promptResult = options.promptResults?.[name];
          if (promptResult === undefined) {
            reply(res, 200, {
              jsonrpc: "2.0",
              id: request.id,
              error: { code: -32602, message: `Unknown prompt: ${name}` },
            });
            return;
          }

          reply(res, 200, {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              ...(promptResult.description === undefined
                ? {}
                : { description: promptResult.description }),
              messages: interpolatePromptMessages(promptResult.messages, args),
            },
          });
          return;
        }

        if (request.method === "tools/call") {
          if (options.callDelayMs !== undefined) {
            await new Promise<void>((resolve) =>
              setTimeout(resolve, options.callDelayMs),
            );
          }

          const name = request.params?.name as string;
          const tool = options.tools.find(
            (candidate) => candidate.name === name,
          );

          if (options.callFailWith !== undefined) {
            if (!res.destroyed && !res.writableEnded) {
              res.writeHead(options.callFailWith, {
                "content-type": "text/plain",
              });
              res.end("nope");
            }
            return;
          }

          reply(res, 200, {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              content: tool?.content ?? [
                { type: "text", text: tool?.result ?? "" },
              ],
              ...(tool?.structured === undefined
                ? {}
                : { structuredContent: tool.structured }),
              ...(tool?.isError === true ? { isError: true } : {}),
            },
          });
          return;
        }

        reply(res, 200, {
          jsonrpc: "2.0",
          id: request.id,
          error: { code: -32601, message: `Unknown method ${request.method}` },
        });
        return;
      }

      // Only notifications arrived; the spec allows a bare 202.
      res.writeHead(202).end();
    })().catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(500).end(String(err));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${String(address.port)}/mcp`,
    methods,
    bodies,
    seenHeaders,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
