import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpStdioServerConfig } from "../../src/types/mcp";
import type { McpToolFixture } from "./mcpServer";

const FIXTURE_SCRIPT_PATH = fileURLToPath(
  new URL("./mcpStdioFixture.ts", import.meta.url),
);

export interface McpStdioToolFixture extends McpToolFixture {
  /** When true, returns `{ cwd, env, args }` as `structuredContent`. */
  echoContext?: boolean;
}

export interface McpStdioFixtureOptions extends Omit<
  McpStdioServerConfig,
  "command" | "args"
> {
  /** Tools the stdio server advertises, in order. */
  tools: readonly McpStdioToolFixture[];
  /** How many tools per `tools/list` page. Omit for a single unpaged reply. */
  pageSize?: number;
  /** Raw stderr chunks written immediately on process startup. */
  startupStderr?: readonly string[];
  /** Raw stderr chunk written on every `tools/call`. */
  callStderr?: string;
  /** Exit with this status code immediately on startup, before handshake. */
  exitCodeOnStart?: number;
  /** Reject the `initialize` request with a JSON-RPC error while staying alive. */
  failInitialize?: boolean;
  /** Exit with code 1 when `tools/call` arrives. */
  crashOnCall?: boolean;
  /** Emit a malformed non-JSON line on stdout before replying to `tools/call`. */
  emitMalformedStdoutOnCall?: boolean;
}

export interface McpStdioSpawnRecord {
  type: "spawn";
  pid: number;
  cwd: string;
  envKeys: string[];
}

export interface McpStdioRequestRecord {
  type: "request";
  pid: number;
  method: string;
  params: Record<string, unknown> | null;
}

export interface McpStdioFixtureLog {
  spawns: McpStdioSpawnRecord[];
  requests: McpStdioRequestRecord[];
  methods: string[];
  pids: number[];
}

export interface McpStdioFixtureHandle {
  /** Ready-to-pass `McpStdioServerConfig` pointing at the real Node fixture. */
  config: McpStdioServerConfig;
  /** Replaces the tools returned by subsequent `tools/list` calls. */
  setTools: (tools: readonly McpStdioToolFixture[]) => void;
  /** Reads every spawn and JSON-RPC request recorded by the child process(es). */
  readLog: () => McpStdioFixtureLog;
  /** Removes the temporary fixture directory. */
  cleanup: () => void;
}

/** Checks whether a spawned child process is still alive via signal 0. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prepares a real Node.js stdio MCP fixture backed by a temp config file.
 *
 * Config is passed via argv rather than `env` so callers can exercise
 * `StdioClientTransport`'s environment allowlist and explicit `env` forwarding
 * without fixture plumbing leaking into `process.env`.
 */
export function createStdioMcpFixture(
  options: McpStdioFixtureOptions,
): McpStdioFixtureHandle {
  const {
    tools,
    pageSize,
    startupStderr,
    callStderr,
    exitCodeOnStart,
    failInitialize,
    crashOnCall,
    emitMalformedStdoutOnCall,
    ...serverConfig
  } = options;

  const dir = mkdtempSync(join(tmpdir(), "mcp-stdio-fixture-"));
  const configPath = join(dir, "config.json");
  const toolsPath = join(dir, "tools.json");
  const recordFile = join(dir, "events.jsonl");

  writeFileSync(toolsPath, JSON.stringify(tools), "utf8");
  writeFileSync(
    configPath,
    JSON.stringify({
      toolsFile: toolsPath,
      recordFile,
      pageSize,
      startupStderr,
      callStderr,
      exitCodeOnStart,
      failInitialize,
      crashOnCall,
      emitMalformedStdoutOnCall,
    }),
    "utf8",
  );

  const config: McpStdioServerConfig = {
    ...serverConfig,
    command: "npx",
    args: ["-q", "--yes", "tsx", FIXTURE_SCRIPT_PATH, configPath],
  };

  return {
    config,
    setTools: (nextTools) => {
      writeFileSync(toolsPath, JSON.stringify(nextTools), "utf8");
    },
    readLog: () => {
      if (!existsSync(recordFile)) {
        return { spawns: [], requests: [], methods: [], pids: [] };
      }
      const lines = readFileSync(recordFile, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "");
      const spawns: McpStdioSpawnRecord[] = [];
      const requests: McpStdioRequestRecord[] = [];

      for (const line of lines) {
        const entry = JSON.parse(line) as
          McpStdioSpawnRecord | McpStdioRequestRecord;
        if (entry.type === "spawn") spawns.push(entry);
        else requests.push(entry);
      }

      return {
        spawns,
        requests,
        methods: requests.map((req) => req.method),
        pids: spawns.map((spawn) => spawn.pid),
      };
    },
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
