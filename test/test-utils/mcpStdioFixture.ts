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

interface FixtureConfig {
  tools?: readonly ToolFixture[];
  toolsFile?: string;
  recordFile?: string;
  pageSize?: number;
  startupStderr?: readonly string[];
  callStderr?: string;
  exitCodeOnStart?: number;
  failInitialize?: boolean;
  crashOnCall?: boolean;
  emitMalformedStdoutOnCall?: boolean;
}

interface JsonRpcRequest {
  jsonrpc: string;
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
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

function handleMessage(request: JsonRpcRequest): void {
  record({
    type: "request",
    pid: process.pid,
    method: request.method,
    params: request.params ?? null,
  });

  if (request.id === undefined) {
    return;
  }

  if (request.method === "initialize") {
    if (config.failInitialize === true) {
      send({
        jsonrpc: "2.0",
        id: request.id,
        error: { code: -32000, message: "Initialize rejected by fixture" },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "stdio-fixture", version: "0.0.1" },
      },
    });
    return;
  }

  if (request.method === "tools/list") {
    const tools = readTools();
    const cursor = request.params?.cursor as string | undefined;
    const size = config.pageSize ?? tools.length;
    const start = cursor === undefined ? 0 : Number(cursor);
    const page = tools.slice(start, start + size);
    const next = start + size;

    send({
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
        nextCursor: next < tools.length ? String(next) : undefined,
      },
    });
    return;
  }

  if (request.method === "tools/call") {
    if (config.callStderr) {
      process.stderr.write(config.callStderr);
    }

    if (config.crashOnCall === true) {
      process.exit(1);
    }

    if (config.emitMalformedStdoutOnCall === true) {
      process.stdout.write(`${JSON.stringify({ invalid: "jsonrpc" })}\n`);
    }

    const name = request.params?.name as string | undefined;
    const tools = readTools();
    const tool = tools.find((candidate) => candidate.name === name);

    if (tool?.echoContext === true) {
      const payload = {
        cwd: process.cwd(),
        env: { ...process.env },
        args: request.params?.arguments ?? {},
      };
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        content: tool?.content ?? [{ type: "text", text: tool?.result ?? "" }],
        ...(tool?.structured === undefined
          ? {}
          : { structuredContent: tool.structured }),
        ...(tool?.isError === true ? { isError: true } : {}),
      },
    });
    return;
  }

  send({
    jsonrpc: "2.0",
    id: request.id,
    error: { code: -32601, message: `Unknown method ${request.method}` },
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
    handleMessage(JSON.parse(trimmed) as JsonRpcRequest);
  }
});

process.stdin.on("end", () => {
  process.exit(0);
});
