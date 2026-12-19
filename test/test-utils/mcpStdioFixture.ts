import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";

const PROTOCOL_VERSION = "2025-06-18";

interface ToolFixture {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  result?: string;
  content?: readonly Record<string, unknown>[];
  structured?: unknown;
  isError?: boolean;
  echoContext?: boolean;
}

interface ResourceFixture {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

interface ResourceTemplateFixture {
  uriTemplate: string;
  name: string;
  description?: string;
  mimeType?: string;
}

interface PromptFixture {
  name: string;
  description?: string;
  arguments?: readonly {
    name: string;
    description?: string;
    required?: boolean;
  }[];
}

interface PromptResultFixture {
  description?: string;
  messages: readonly Record<string, unknown>[];
}

interface ElicitOnCallConfig {
  mode?: "form" | "url";
  message: string;
  requestedSchema?: Record<string, unknown>;
  url?: string;
  elicitationId?: string;
}

interface ProgressStepFixture {
  delayMs: number;
  progress: number;
  total?: number;
  message?: string;
}

interface FixtureConfig {
  tools?: readonly ToolFixture[];
  toolsFile?: string;
  resources?: readonly ResourceFixture[];
  resourcesFile?: string;
  resourceTemplates?: readonly ResourceTemplateFixture[];
  resourceContents?: Record<string, readonly Record<string, unknown>[]>;
  advertiseResources?: boolean;
  omitResourceTemplatesMethod?: boolean;
  failResourceTemplatesWith?: { code: number; message: string };
  prompts?: readonly PromptFixture[];
  promptsFile?: string;
  promptResults?: Record<string, PromptResultFixture>;
  advertisePrompts?: boolean;
  instructions?: string;
  progressStepsOnCall?: readonly ProgressStepFixture[];
  recordFile?: string;
  pageSize?: number;
  startupStderr?: readonly string[];
  callStderr?: string;
  callDelayMs?: number;
  elicitOnCall?: ElicitOnCallConfig;
  exitCodeOnStart?: number;
  failInitialize?: boolean;
  crashOnCall?: boolean;
  emitMalformedStdoutOnCall?: boolean;
}

interface JsonRpcMessage {
  jsonrpc: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const configPath = process.argv[2];
if (!configPath) {
  process.stderr.write("Missing fixture config path\n");
  process.exit(2);
}

const config = JSON.parse(readFileSync(configPath, "utf8")) as FixtureConfig;

function record(entry: Record<string, unknown>): void {
  if (!config.recordFile) return;
  appendFileSync(config.recordFile, `${JSON.stringify(entry)}\n`, "utf8");
}

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function readTools(): readonly ToolFixture[] {
  if (config.toolsFile) {
    return JSON.parse(readFileSync(config.toolsFile, "utf8")) as ToolFixture[];
  }
  return config.tools ?? [];
}

function readResources(): readonly ResourceFixture[] {
  if (config.resourcesFile) {
    return JSON.parse(
      readFileSync(config.resourcesFile, "utf8"),
    ) as ResourceFixture[];
  }
  return config.resources ?? [];
}

function readPrompts(): readonly PromptFixture[] {
  if (config.promptsFile) {
    return JSON.parse(
      readFileSync(config.promptsFile, "utf8"),
    ) as PromptFixture[];
  }
  return config.prompts ?? [];
}

function paginate<T>(
  items: readonly T[],
  cursor: string | undefined,
): { page: T[]; nextCursor: string | undefined } {
  const size = config.pageSize ?? items.length;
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

let elicitSeq = 0;
const pendingResponses = new Map<
  string | number,
  (response: JsonRpcMessage) => void
>();

record({
  type: "spawn",
  pid: process.pid,
  cwd: process.cwd(),
  envKeys: Object.keys(process.env),
});

for (const chunk of config.startupStderr ?? []) {
  process.stderr.write(chunk);
}

if (config.exitCodeOnStart !== undefined) {
  process.exit(config.exitCodeOnStart);
}

function handleMessage(message: JsonRpcMessage): void {
  if (message.method === undefined) {
    if (message.id !== undefined) {
      const resolve = pendingResponses.get(message.id);
      if (resolve) {
        pendingResponses.delete(message.id);
        resolve(message);
      }
    }
    return;
  }

  record({
    type: "request",
    pid: process.pid,
    method: message.method,
    params: message.params ?? null,
  });

  if (message.id === undefined) {
    return;
  }

  const requestId = message.id;

  if (message.method === "initialize") {
    if (config.failInitialize === true) {
      send({
        jsonrpc: "2.0",
        id: requestId,
        error: { code: -32000, message: "Initialize rejected by fixture" },
      });
      return;
    }

    const hasResources =
      config.advertiseResources === true ||
      config.resourcesFile !== undefined ||
      config.resources !== undefined ||
      config.resourceTemplates !== undefined;
    const hasPrompts =
      config.advertisePrompts === true ||
      config.promptsFile !== undefined ||
      config.prompts !== undefined;

    send({
      jsonrpc: "2.0",
      id: requestId,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          ...(hasResources ? { resources: {} } : {}),
          ...(hasPrompts ? { prompts: {} } : {}),
        },
        serverInfo: { name: "stdio-fixture", version: "0.0.1" },
        ...(config.instructions === undefined
          ? {}
          : { instructions: config.instructions }),
      },
    });
    return;
  }

  if (message.method === "tools/list") {
    const { page, nextCursor } = paginate(
      readTools(),
      message.params?.cursor as string | undefined,
    );

    send({
      jsonrpc: "2.0",
      id: requestId,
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

  if (message.method === "resources/list") {
    const { page, nextCursor } = paginate(
      readResources(),
      message.params?.cursor as string | undefined,
    );

    send({
      jsonrpc: "2.0",
      id: requestId,
      result: {
        resources: page,
        nextCursor,
      },
    });
    return;
  }

  if (message.method === "resources/templates/list") {
    if (config.omitResourceTemplatesMethod === true) {
      send({
        jsonrpc: "2.0",
        id: requestId,
        error: {
          code: -32601,
          message: "Method not found: resources/templates/list",
        },
      });
      return;
    }
    if (config.failResourceTemplatesWith !== undefined) {
      send({
        jsonrpc: "2.0",
        id: requestId,
        error: config.failResourceTemplatesWith,
      });
      return;
    }

    const { page, nextCursor } = paginate(
      config.resourceTemplates ?? [],
      message.params?.cursor as string | undefined,
    );

    send({
      jsonrpc: "2.0",
      id: requestId,
      result: {
        resourceTemplates: page,
        nextCursor,
      },
    });
    return;
  }

  if (message.method === "resources/read") {
    const uri = message.params?.uri as string;
    const contents = config.resourceContents?.[uri];
    if (contents === undefined) {
      send({
        jsonrpc: "2.0",
        id: requestId,
        error: { code: -32002, message: `Resource not found: ${uri}` },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id: requestId,
      result: { contents },
    });
    return;
  }

  if (message.method === "prompts/list") {
    const { page, nextCursor } = paginate(
      readPrompts(),
      message.params?.cursor as string | undefined,
    );

    send({
      jsonrpc: "2.0",
      id: requestId,
      result: {
        prompts: page,
        nextCursor,
      },
    });
    return;
  }

  if (message.method === "prompts/get") {
    const name = message.params?.name as string;
    const args = message.params?.arguments as
      Record<string, unknown> | undefined;
    const promptResult = config.promptResults?.[name];
    if (promptResult === undefined) {
      send({
        jsonrpc: "2.0",
        id: requestId,
        error: { code: -32602, message: `Unknown prompt: ${name}` },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id: requestId,
      result: {
        ...(promptResult.description === undefined
          ? {}
          : { description: promptResult.description }),
        messages: interpolatePromptMessages(promptResult.messages, args),
      },
    });
    return;
  }

  if (message.method === "tools/call") {
    if (config.callStderr) {
      process.stderr.write(config.callStderr);
    }

    if (config.crashOnCall === true) {
      process.exit(1);
    }

    if (config.emitMalformedStdoutOnCall === true) {
      process.stdout.write(`${JSON.stringify({ invalid: "jsonrpc" })}\n`);
    }

    const respondToCall = (): void => {
      if (config.elicitOnCall !== undefined) {
        const elicitId = `elicit-${String(++elicitSeq)}`;
        pendingResponses.set(elicitId, (response) => {
          if (response.error !== undefined) {
            send({
              jsonrpc: "2.0",
              id: requestId,
              result: {
                content: [{ type: "text", text: response.error.message }],
                isError: true,
              },
            });
            return;
          }
          send({
            jsonrpc: "2.0",
            id: requestId,
            result: {
              content: [
                { type: "text", text: JSON.stringify(response.result) },
              ],
              structuredContent: response.result,
            },
          });
        });

        send({
          jsonrpc: "2.0",
          id: elicitId,
          method: "elicitation/create",
          params: config.elicitOnCall,
        });
        return;
      }

      const name = message.params?.name as string | undefined;
      const tools = readTools();
      const tool = tools.find((candidate) => candidate.name === name);

      if (tool?.echoContext === true) {
        const payload = {
          cwd: process.cwd(),
          env: { ...process.env },
          args: message.params?.arguments ?? {},
        };
        send({
          jsonrpc: "2.0",
          id: requestId,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
          },
        });
        return;
      }

      send({
        jsonrpc: "2.0",
        id: requestId,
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
    };

    const finishCall = (): void => {
      if (config.callDelayMs !== undefined) {
        setTimeout(respondToCall, config.callDelayMs);
      } else {
        respondToCall();
      }
    };

    const meta = message.params?._meta as
      { progressToken?: string | number } | undefined;
    const progressToken = meta?.progressToken;
    const steps = config.progressStepsOnCall ?? [];

    if (steps.length > 0) {
      const emitStep = (index: number): void => {
        const step = steps[index];
        if (progressToken !== undefined) {
          send({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: {
              progressToken,
              progress: step.progress,
              ...(step.total === undefined ? {} : { total: step.total }),
              ...(step.message === undefined ? {} : { message: step.message }),
            },
          });
        }
        if (index + 1 < steps.length) {
          setTimeout(
            () => {
              emitStep(index + 1);
            },
            steps[index + 1].delayMs,
          );
        } else {
          finishCall();
        }
      };
      setTimeout(() => {
        emitStep(0);
      }, steps[0].delayMs);
    } else {
      finishCall();
    }
    return;
  }

  send({
    jsonrpc: "2.0",
    id: requestId,
    error: { code: -32601, message: `Unknown method ${message.method}` },
  });
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    handleMessage(JSON.parse(trimmed) as JsonRpcMessage);
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
