import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgent } from "~/agents/createAgent.js";
import { aiClients } from "~/config/config.js";
import { createMcpToolset } from "~/tools/mcpConnector.js";
import { buildToolRegistry } from "~/tools/toolRegistry.js";
import type { McpToolset } from "~/types/mcp.js";
import { libLog, resetLibLogger } from "~~/test/test-utils/logger.js";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
import {
  createStdioMcpFixture,
  isProcessAlive,
  type McpStdioFixtureHandle,
} from "~~/test/test-utils/mcpStdioServer.js";
import {
  delta,
  installStreamFake,
  streamFake,
} from "~~/test/test-utils/streamLlm.js";
import { parseToolError } from "~~/test/test-utils/tools.js";

const fixtures: McpStdioFixtureHandle[] = [];
const httpServers: McpServerHandle[] = [];
const toolsets: McpToolset[] = [];
const tempDirs: string[] = [];

function trackFixture(handle: McpStdioFixtureHandle): McpStdioFixtureHandle {
  fixtures.push(handle);
  return handle;
}

function trackHttp(handle: McpServerHandle): McpServerHandle {
  httpServers.push(handle);
  return handle;
}

function trackToolset(toolset: McpToolset): McpToolset {
  toolsets.push(toolset);
  return toolset;
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-stdio-cwd-"));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Condition not met within ${String(timeoutMs)}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeEach(() => {
  resetLibLogger();
});

afterEach(async () => {
  for (const toolset of toolsets.splice(0)) await toolset.close();
  for (const server of httpServers.splice(0)) await server.close();
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createMcpToolset — stdio transport", () => {
  it("lists tools over stdio, maps OpenAI schemas, and defaults to legacy version negotiation", async () => {
    const fixture = trackFixture(
      createStdioMcpFixture({
        namespace: "local",
        clientInfo: { name: "custom-stdio", version: "2.3.4" },
        tools: [
          {
            name: "read.file",
            description: "Read a file from disk",
            inputSchema: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
            result: "file-body",
          },
          { name: "ping" },
        ],
      }),
    );

    const toolset = trackToolset(await createMcpToolset([fixture.config]));

    expect(toolset.definitions).toStrictEqual([
      {
        type: "function",
        function: {
          name: "local__read_file",
          description: "Read a file from disk",
          parameters: {
            type: "object",
            properties: { path: { type: "string" } },
            required: ["path"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "local__ping",
          description: "local: ping",
          parameters: { type: "object", properties: {} },
        },
      },
    ]);

    const log = fixture.readLog();
    // Default stdio negotiation is legacy: no `server/discover` probe and one spawn only.
    expect(log.pids).toHaveLength(1);
    expect(log.methods).toStrictEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    expect(log.requests[0]?.params).toMatchObject({
      clientInfo: { name: "custom-stdio", version: "2.3.4" },
    });

    const handler = toolset.specs[0].make({ userId: "u-1" });
    await expect(
      handler(
        { path: "/tmp/a.txt" },
        { toolCallId: "c1", callIndex: 1, callTotal: 1 },
      ),
    ).resolves.toBe("file-body");

    const afterCall = fixture.readLog();
    expect(afterCall.requests.at(-1)).toMatchObject({
      method: "tools/call",
      params: { name: "read.file", arguments: { path: "/tmp/a.txt" } },
    });

    const childPid = log.pids[0];
    await toolset.close();
    expect(toolset.definitions).toStrictEqual([]);
    expect(toolset.specs).toStrictEqual([]);
    await waitUntil(() => !isProcessAlive(childPid));
    expect(isProcessAlive(childPid)).toBe(false);
    // Intentional close must not warn about unexpected termination.
    expect(libLog.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      "[mcp] Stdio server connection closed unexpectedly",
    );
    // Second close is idempotent.
    await expect(toolset.close()).resolves.toBeUndefined();
  });

  it("supports explicit transport discriminant, pagination, exclude, structuredContent, isError, policy, and refresh", async () => {
    const fixture = trackFixture(
      createStdioMcpFixture({
        transport: "stdio",
        pageSize: 2,
        exclude: ["hidden"],
        policy: { maxCalls: 2, concurrency: 1, requireConfirmation: true },
        tools: [
          { name: "hidden", result: "nope" },
          { name: "stats", result: "fallback", structured: { count: 7 } },
          { name: "boom", result: "disk full", isError: true },
        ],
      }),
    );

    const toolset = trackToolset(await createMcpToolset([fixture.config]));
    expect(toolset.definitions.map((d) => d.function.name)).toStrictEqual([
      "stats",
      "boom",
    ]);
    expect(
      fixture.readLog().methods.filter((m) => m === "tools/list"),
    ).toHaveLength(2);

    const onConfirm = vi.fn(() => true);
    const registry = buildToolRegistry({ userId: "u-1" }, toolset.specs, {
      onConfirm,
    });
    const execCtx = { toolCallId: "c1", callIndex: 1, callTotal: 2 };

    await expect(registry.handlers.stats({}, execCtx)).resolves.toStrictEqual({
      count: 7,
    });

    const errResult = await registry.handlers.boom({}, execCtx);
    expect(parseToolError(errResult)).toStrictEqual({
      code: "MCP_TOOL_ERROR",
      message: "disk full",
    });

    // Live refresh picks up updated server tool list in place.
    const liveDefs = toolset.definitions;
    const liveSpecs = toolset.specs;
    fixture.setTools([{ name: "renamed", result: "ok" }]);
    await toolset.refresh();
    expect(liveDefs.map((d) => d.function.name)).toStrictEqual(["renamed"]);
    expect(liveSpecs.map((s) => s.name)).toStrictEqual(["renamed"]);
  });

  it("honors explicit versionNegotiation overrides on both stdio and HTTP", async () => {
    const stdioFixture = trackFixture(
      createStdioMcpFixture({
        versionNegotiation: { mode: "auto" },
        tools: [{ name: "ping", result: "pong" }],
      }),
    );
    const httpServer = trackHttp(
      await startMcpServer({ tools: [{ name: "ping", result: "pong" }] }),
    );

    const toolset = trackToolset(
      await createMcpToolset([
        stdioFixture.config,
        {
          url: httpServer.url,
          namespace: "http",
          versionNegotiation: { mode: "legacy" },
        },
      ]),
    );

    const stdioLog = stdioFixture.readLog();
    // Explicit `auto` on stdio spawns a disposable sibling to probe `server/discover`, then the session child.
    expect(stdioLog.pids).toHaveLength(2);
    expect(stdioLog.methods).toStrictEqual([
      "server/discover",
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    // Explicit `legacy` on HTTP skips `server/discover`.
    expect(httpServer.methods).toStrictEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);

    expect(toolset.definitions.map((d) => d.function.name)).toStrictEqual([
      "ping",
      "http__ping",
    ]);

    await toolset.close();
    for (const pid of stdioLog.pids) {
      await waitUntil(() => !isProcessAlive(pid));
      expect(isProcessAlive(pid)).toBe(false);
    }
  });

  it("pipes stdio stderr to logger.debug by default and flushes trailing partial lines on exit", async () => {
    const fixture = trackFixture(
      createStdioMcpFixture({
        namespace: "fs",
        startupStderr: ["boot line 1\r\n\nboot ", "line 2\n"],
        callStderr: "trailing-without-newline",
        tools: [{ name: "echo", result: "ok" }],
      }),
    );

    const toolset = trackToolset(await createMcpToolset([fixture.config]));
    await waitUntil(() =>
      libLog.debug.mock.calls.some(
        ([payload, msg]) =>
          msg === "[mcp] Stdio server stderr" &&
          (payload as { stderr?: string }).stderr === "boot line 2",
      ),
    );

    const handler = toolset.specs[0].make({ userId: "u-1" });
    await expect(
      handler({}, { toolCallId: "c1", callIndex: 1, callTotal: 1 }),
    ).resolves.toBe("ok");

    // Closing ends the child stderr pipe, flushing the trailing chunk without `\n`.
    await toolset.close();
    await waitUntil(() =>
      libLog.debug.mock.calls.some(
        ([payload, msg]) =>
          msg === "[mcp] Stdio server stderr" &&
          (payload as { stderr?: string }).stderr ===
            "trailing-without-newline",
      ),
    );

    const stderrLogs = libLog.debug.mock.calls
      .filter(([, msg]) => msg === "[mcp] Stdio server stderr")
      .map(([payload]) => payload);

    expect(stderrLogs).toStrictEqual([
      { namespace: "fs", command: "npx", stderr: "boot line 1" },
      { namespace: "fs", command: "npx", stderr: "boot line 2" },
      {
        namespace: "fs",
        command: "npx",
        stderr: "trailing-without-newline",
      },
    ]);
  });

  it("supports stderr: ignore and stderr: inherit without piping into logger", async () => {
    const ignored = trackFixture(
      createStdioMcpFixture({
        namespace: "ign",
        stderr: "ignore",
        startupStderr: ["should-not-be-logged\n"],
        tools: [{ name: "a", result: "1" }],
      }),
    );
    const inherited = trackFixture(
      createStdioMcpFixture({
        namespace: "inh",
        stderr: "inherit",
        tools: [{ name: "b", result: "2" }],
      }),
    );

    const toolset = trackToolset(
      await createMcpToolset([ignored.config, inherited.config]),
    );
    expect(toolset.definitions.map((d) => d.function.name)).toStrictEqual([
      "ign__a",
      "inh__b",
    ]);

    await toolset.close();
    const stderrLogs = libLog.debug.mock.calls.filter(
      ([, msg]) => msg === "[mcp] Stdio server stderr",
    );
    expect(stderrLogs).toStrictEqual([]);
  });

  it("isolates ambient env secrets while forwarding explicit env and cwd", async () => {
    const workDir = makeTempDir();
    const previousSentinel = process.env.MCP_TEST_SECRET_SENTINEL;
    process.env.MCP_TEST_SECRET_SENTINEL = "must-not-leak";

    try {
      const fixture = trackFixture(
        createStdioMcpFixture({
          cwd: workDir,
          env: { MCP_ALLOWED_TOKEN: "explicit-ok" },
          tools: [{ name: "ctx", echoContext: true }],
        }),
      );

      const toolset = trackToolset(await createMcpToolset([fixture.config]));
      const handler = toolset.specs[0].make({ userId: "u-1" });
      const result = (await handler(
        { flag: true },
        { toolCallId: "c1", callIndex: 1, callTotal: 1 },
      )) as {
        cwd: string;
        env: Record<string, string | undefined>;
        args: Record<string, unknown>;
      };

      expect(result.cwd).toBe(realpathSync(workDir));
      expect(result.env.MCP_ALLOWED_TOKEN).toBe("explicit-ok");
      expect(result.env.MCP_TEST_SECRET_SENTINEL).toBeUndefined();
      expect(result.args).toStrictEqual({ flag: true });
    } finally {
      if (previousSentinel === undefined) {
        delete process.env.MCP_TEST_SECRET_SENTINEL;
      } else {
        process.env.MCP_TEST_SECRET_SENTINEL = previousSentinel;
      }
    }
  });

  it("enforces maxBufferSize and logs transport errors on malformed stdout", async () => {
    const noisy = trackFixture(
      createStdioMcpFixture({
        namespace: "noisy",
        emitMalformedStdoutOnCall: true,
        tools: [{ name: "talk", result: "clean-reply" }],
      }),
    );
    const tiny = trackFixture(
      createStdioMcpFixture({
        namespace: "tiny",
        maxBufferSize: 512,
        tools: [{ name: "huge", result: "x".repeat(1024) }],
      }),
    );

    const toolset = trackToolset(
      await createMcpToolset([noisy.config, tiny.config]),
    );
    const execCtx = { toolCallId: "c1", callIndex: 1, callTotal: 1 };

    const noisyResult = await toolset.specs[0].make({ userId: "u-1" })(
      {},
      execCtx,
    );
    expect(noisyResult).toBe("clean-reply");
    expect(libLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "noisy",
        command: "npx",
      }),
      "[mcp] Stdio transport error",
    );

    const tinyResult = await toolset.specs[1].make({ userId: "u-1" })(
      {},
      execCtx,
    );
    expect(parseToolError(tinyResult).code).toBe("MCP_CALL_FAILED");
  });

  it("surfaces unexpected child crash as MCP_CALL_FAILED and warns on unexpected close", async () => {
    const fixture = trackFixture(
      createStdioMcpFixture({
        namespace: "fragile",
        crashOnCall: true,
        tools: [{ name: "die", result: "never" }],
      }),
    );

    const toolset = trackToolset(await createMcpToolset([fixture.config]));
    const handler = toolset.specs[0].make({ userId: "u-1" });

    const outcome = await handler(
      {},
      { toolCallId: "c1", callIndex: 1, callTotal: 1 },
    );
    expect(parseToolError(outcome).code).toBe("MCP_CALL_FAILED");

    await waitUntil(() =>
      libLog.warn.mock.calls.some(
        ([, msg]) =>
          msg === "[mcp] Stdio server connection closed unexpectedly",
      ),
    );
    expect(libLog.warn).toHaveBeenCalledWith(
      { namespace: "fragile", command: "npx" },
      "[mcp] Stdio server connection closed unexpectedly",
    );
  });

  it("rejects on spawn/startup errors and cleans up earlier or pending stdio child processes", async () => {
    await expect(
      createMcpToolset([{ command: "definitely-not-a-real-binary-xyz-999" }]),
    ).rejects.toThrow();

    const earlyExit = trackFixture(
      createStdioMcpFixture({ exitCodeOnStart: 1, tools: [] }),
    );
    await expect(createMcpToolset([earlyExit.config])).rejects.toThrow();

    const first = trackFixture(
      createStdioMcpFixture({ tools: [{ name: "ok", result: "1" }] }),
    );
    const badInit = trackFixture(
      createStdioMcpFixture({ failInitialize: true, tools: [] }),
    );

    await expect(
      createMcpToolset([first.config, badInit.config]),
    ).rejects.toThrow("Initialize rejected by fixture");

    const firstPid = first.readLog().pids[0];
    const badInitPid = badInit.readLog().pids[0];
    await waitUntil(
      () => !isProcessAlive(firstPid) && !isProcessAlive(badInitPid),
    );
    expect(isProcessAlive(firstPid)).toBe(false);
    expect(isProcessAlive(badInitPid)).toBe(false);
    expect(libLog.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      "[mcp] Stdio server connection closed unexpectedly",
    );
  });

  it("works end to end inside createAgent and shuts down the child on agent.close()", async () => {
    const fixture = trackFixture(
      createStdioMcpFixture({
        namespace: "calc",
        tools: [
          {
            name: "double",
            description: "Doubles a number",
            inputSchema: {
              type: "object",
              properties: { n: { type: "number" } },
              required: ["n"],
            },
            result: "42",
          },
        ],
      }),
    );

    installStreamFake(
      aiClients(),
      streamFake([], {
        respond: (body) => {
          const messages = body.messages as {
            role: string;
            content?: string;
          }[];
          const toolMessage = messages.find((m) => m.role === "tool");
          if (toolMessage !== undefined) {
            return [
              delta(
                `The doubled value is ${toolMessage.content ?? ""}.`,
                "stop",
              ),
            ];
          }
          return [
            delta("", "tool_calls", {
              tool_calls: [
                {
                  index: 0,
                  id: "call_stdio_1",
                  type: "function",
                  function: { name: "calc__double", arguments: '{"n":21}' },
                },
              ],
            }),
          ];
        },
      }),
    );

    const agent = await createAgent({
      model: { model: "test-model" },
      systemInstructions: "Use tools.",
      tools: { mcp: [fixture.config] },
    });

    const result = await agent.complete({ message: "Double 21" });
    expect(result.text).toBe("The doubled value is 42.");
    expect(result.toolsUsed).toStrictEqual(["calc__double"]);

    const pid = fixture.readLog().pids[0];
    await agent.close();
    await waitUntil(() => !isProcessAlive(pid));
    expect(isProcessAlive(pid)).toBe(false);
  });
});
