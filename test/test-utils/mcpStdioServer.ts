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
import type { McpStdioServerConfig } from "../../src/tools/mcp";
import type {
  McpPromptFixture,
  McpPromptResultFixture,
  McpResourceFixture,
  McpResourceTemplateFixture,
  McpToolFixture,
} from "./mcpServer";

const FIXTURE_SCRIPT_PATH = fileURLToPath(
  new URL("./mcpStdioFixture.ts", import.meta.url),
);

export interface McpStdioToolFixture extends McpToolFixture {
  /** When true, returns `{ cwd, env, args }` as `structuredContent`. */
  echoContext?: boolean;
}

export interface McpStdioElicitConfig {
  mode?: "form" | "url";
  message: string;
  requestedSchema?: Record<string, unknown>;
  url?: string;
  elicitationId?: string;
}

export interface McpStdioFixtureOptions extends Omit<
  McpStdioServerConfig,
  "command" | "args"
> {
  /** Tools the stdio server advertises, in order. */
  tools: readonly McpStdioToolFixture[];
  /** Resources advertised via `resources/list`. Advertises `capabilities.resources` when provided. */
  resources?: readonly McpResourceFixture[];
  /** Resource templates advertised via `resources/templates/list`. */
  resourceTemplates?: readonly McpResourceTemplateFixture[];
  /** Map of resource URI to `resources/read` `contents` blocks. */
  resourceContents?: Record<string, readonly Record<string, unknown>[]>;
  /** Explicitly advertise `capabilities.resources` even if `resources` starts empty. */
  advertiseResources?: boolean;
  /** Return `-32601` for `resources/templates/list`. */
  omitResourceTemplatesMethod?: boolean;
  /** Return a custom JSON-RPC error for `resources/templates/list`. */
  failResourceTemplatesWith?: { code: number; message: string };
  /** Prompts advertised via `prompts/list`. Advertises `capabilities.prompts` when provided. */
  prompts?: readonly McpPromptFixture[];
  /** Map of prompt name to `prompts/get` payload. */
  promptResults?: Record<string, McpPromptResultFixture>;
  /** Explicitly advertise `capabilities.prompts` even if `prompts` starts empty. */
  advertisePrompts?: boolean;
  /** How many items per paginated list page. Omit for a single unpaged reply. */
  pageSize?: number;
  /** Raw stderr chunks written immediately on process startup. */
  startupStderr?: readonly string[];
  /** Raw stderr chunk written on every `tools/call`. */
  callStderr?: string;
  /** Delay `tools/call` responses by this many milliseconds. */
  callDelayMs?: number;
  /** Send an `elicitation/create` request to the client during `tools/call` and return its result. */
  elicitOnCall?: McpStdioElicitConfig;
  /** Optional server-wide usage instructions returned in the `initialize` reply. */
  instructions?: string;
  /** Emit scheduled `notifications/progress` frames during `tools/call` when `_meta.progressToken` is set. */
  progressStepsOnCall?: readonly {
    delayMs: number;
    progress: number;
    total?: number;
    message?: string;
  }[];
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
  /** Replaces the resources returned by subsequent `resources/list` calls. */
  setResources: (resources: readonly McpResourceFixture[]) => void;
  /** Replaces the prompts returned by subsequent `prompts/list` calls. */
  setPrompts: (prompts: readonly McpPromptFixture[]) => void;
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
    resources,
    resourceTemplates,
    resourceContents,
    advertiseResources,
    omitResourceTemplatesMethod,
    failResourceTemplatesWith,
    prompts,
    promptResults,
    advertisePrompts,
    pageSize,
    startupStderr,
    callStderr,
    callDelayMs,
    elicitOnCall,
    instructions,
    progressStepsOnCall,
    exitCodeOnStart,
    failInitialize,
    crashOnCall,
    emitMalformedStdoutOnCall,
    ...serverConfig
  } = options;

  const dir = mkdtempSync(join(tmpdir(), "mcp-stdio-fixture-"));
  const configPath = join(dir, "config.json");
  const toolsPath = join(dir, "tools.json");
  const resourcesPath = join(dir, "resources.json");
  const promptsPath = join(dir, "prompts.json");
  const recordFile = join(dir, "events.jsonl");

  const hasResources =
    resources !== undefined ||
    resourceTemplates !== undefined ||
    advertiseResources === true;
  const hasPrompts = prompts !== undefined || advertisePrompts === true;

  writeFileSync(toolsPath, JSON.stringify(tools), "utf8");
  if (hasResources) {
    writeFileSync(resourcesPath, JSON.stringify(resources ?? []), "utf8");
  }
  if (hasPrompts) {
    writeFileSync(promptsPath, JSON.stringify(prompts ?? []), "utf8");
  }
  writeFileSync(
    configPath,
    JSON.stringify({
      toolsFile: toolsPath,
      ...(hasResources ? { resourcesFile: resourcesPath } : {}),
      resourceTemplates,
      resourceContents,
      advertiseResources,
      omitResourceTemplatesMethod,
      failResourceTemplatesWith,
      ...(hasPrompts ? { promptsFile: promptsPath } : {}),
      promptResults,
      advertisePrompts,
      recordFile,
      pageSize,
      startupStderr,
      callStderr,
      callDelayMs,
      elicitOnCall,
      instructions,
      progressStepsOnCall,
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
    setResources: (nextResources) => {
      writeFileSync(resourcesPath, JSON.stringify(nextResources), "utf8");
    },
    setPrompts: (nextPrompts) => {
      writeFileSync(promptsPath, JSON.stringify(nextPrompts), "utf8");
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
