import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgent } from "~/agents/createAgent.js";
import {
  createMcpToolset,
  type McpProgressContext,
  type McpToolset,
} from "~/tools/mcp/index.js";
import { libLog, resetLibLogger } from "~~/test/test-utils/logger.js";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
import {
  createStdioMcpFixture,
  type McpStdioFixtureHandle,
} from "~~/test/test-utils/mcpStdioServer.js";
import { parseToolError } from "~~/test/test-utils/tools.js";

const STDIO_TEST_TIMEOUT_MS = 25_000;

const httpServers: McpServerHandle[] = [];
const stdioFixtures: McpStdioFixtureHandle[] = [];
const toolsets: McpToolset[] = [];

async function spawnHttp(
  options: Parameters<typeof startMcpServer>[0],
): Promise<McpServerHandle> {
  const handle = await startMcpServer(options);
  httpServers.push(handle);
  return handle;
}

function spawnStdio(
  options: Parameters<typeof createStdioMcpFixture>[0],
): McpStdioFixtureHandle {
  const handle = createStdioMcpFixture(options);
  stdioFixtures.push(handle);
  return handle;
}

async function connect(
  configs: Parameters<typeof createMcpToolset>[0],
): Promise<McpToolset> {
  const toolset = await createMcpToolset(configs);
  toolsets.push(toolset);
  return toolset;
}

async function invokeSpec(
  spec: McpToolset["specs"][number],
  toolCallId = "call-1",
): Promise<unknown> {
  return spec.make({ userId: "u-1" })(
    {},
    {
      toolCallId,
      signal: new AbortController().signal,
      callIndex: 1,
      callTotal: 1,
    },
  );
}

beforeEach(() => {
  resetLibLogger();
});

afterEach(async () => {
  await Promise.allSettled(toolsets.splice(0).map((t) => t.close()));
  await Promise.allSettled(httpServers.splice(0).map((s) => s.close()));
  for (const fixture of stdioFixtures.splice(0)) {
    fixture.cleanup();
  }
});

describe("MCP progress and server instructions", () => {
  it("returns empty instructions for zero servers and exposes non-empty instructions on agent.mcp", async () => {
    const empty = await connect([]);
    expect(empty.instructions).toEqual([]);

    const withNotes = await spawnHttp({
      tools: [{ name: "query", result: "ok" }],
      instructions: "Always inspect schema before calling query.",
    });
    const blankNotes = await spawnHttp({
      tools: [{ name: "ping", result: "pong" }],
      instructions: "   \n  ",
    });
    const noNotes = await spawnHttp({
      tools: [{ name: "status", result: "up" }],
    });

    const agent = await createAgent({
      model: { model: "gpt-4o-mini" },
      systemInstructions: "Base prompt.",
      tools: {
        mcp: [
          { url: withNotes.url, namespace: "sql" },
          { url: blankNotes.url, namespace: "blank" },
          { url: noNotes.url, namespace: "plain" },
        ],
      },
    });

    try {
      const ref = agent.mcp?.instructions;
      expect(ref).toEqual([
        {
          namespace: "sql",
          instructions: "Always inspect schema before calling query.",
        },
      ]);

      await agent.mcp?.refresh();
      expect(agent.mcp?.instructions).toBe(ref);
      expect(ref).toEqual([
        {
          namespace: "sql",
          instructions: "Always inspect schema before calling query.",
        },
      ]);
    } finally {
      await agent.close();
    }

    expect(agent.mcp?.instructions).toEqual([]);
  });

  it(
    "collects stdio server instructions without namespace and streams onProgress ticks",
    async () => {
      const received: {
        progress: number;
        total?: number;
        message?: string;
        context: McpProgressContext;
      }[] = [];

      const mediaFixture = spawnStdio({
        namespace: "media",
        tools: [{ name: "encode", result: "encoded.mp4" }],
        instructions: "Use crop before captions.",
        progressStepsOnCall: [
          { delayMs: 25, progress: 1, total: 2, message: "pass 1" },
          { delayMs: 25, progress: 2, total: 2, message: "pass 2" },
        ],
        // Keep the response out of the same stdout chunk as the final progress
        // notification; the SDK defers notifications to a microtask while
        // deleting `_progressHandlers` synchronously on response.
        callDelayMs: 250,
        onProgress: (progress, context) => {
          received.push({
            progress: progress.progress,
            total: progress.total,
            message: progress.message,
            context,
          });
        },
      });

      const unnamedThrowing = spawnStdio({
        tools: [{ name: "export", result: "done" }],
        instructions: "Unnamed server rule.",
        progressStepsOnCall: [{ delayMs: 20, progress: 50 }],
        callDelayMs: 250,
        onProgress: () => {
          throw new Error("UI spinner exploded");
        },
      });

      const toolset = await connect([
        mediaFixture.config,
        unnamedThrowing.config,
      ]);

      expect(toolset.instructions).toEqual([
        { namespace: "media", instructions: "Use crop before captions." },
        { instructions: "Unnamed server rule." },
      ]);

      const encodeSpec = toolset.specs.find((s) => s.name === "media__encode");
      const exportSpec = toolset.specs.find((s) => s.name === "export");
      if (!encodeSpec || !exportSpec) throw new Error("Expected both specs");

      expect(await invokeSpec(encodeSpec, "tc-99")).toBe("encoded.mp4");
      expect(received).toEqual([
        {
          progress: 1,
          total: 2,
          message: "pass 1",
          context: {
            namespace: "media",
            operation: "tool",
            target: "encode",
            toolCallId: "tc-99",
          },
        },
        {
          progress: 2,
          total: 2,
          message: "pass 2",
          context: {
            namespace: "media",
            operation: "tool",
            target: "encode",
            toolCallId: "tc-99",
          },
        },
      ]);

      expect(await invokeSpec(exportSpec, "tc-100")).toBe("done");
      expect(libLog.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: "tool",
          target: "export",
        }),
        "[mcp] onProgress callback threw an error",
      );
    },
    STDIO_TEST_TIMEOUT_MS,
  );

  it(
    "resets timeout on progress without onProgress and enforces maxTotalTimeoutMs",
    async () => {
      const aliveFixture = spawnStdio({
        namespace: "alive",
        tools: [{ name: "render", result: "finished" }],
        requestTimeoutMs: 2_200,
        resetTimeoutOnProgress: true,
        progressStepsOnCall: [
          { delayMs: 1_000, progress: 1, total: 3 },
          { delayMs: 1_000, progress: 2, total: 3 },
          { delayMs: 1_000, progress: 3, total: 3 },
        ],
      });

      const cappedFixture = spawnStdio({
        namespace: "capped",
        tools: [{ name: "forever", result: "never" }],
        requestTimeoutMs: 2_200,
        resetTimeoutOnProgress: true,
        maxTotalTimeoutMs: 2_600,
        progressStepsOnCall: [
          { delayMs: 1_000, progress: 1 },
          { delayMs: 1_000, progress: 2 },
          { delayMs: 1_000, progress: 3 },
          { delayMs: 1_000, progress: 4 },
        ],
      });

      const toolset = await connect([
        aliveFixture.config,
        cappedFixture.config,
      ]);

      const aliveSpec = toolset.specs.find((s) => s.name === "alive__render");
      const cappedSpec = toolset.specs.find(
        (s) => s.name === "capped__forever",
      );
      if (!aliveSpec || !cappedSpec) throw new Error("Expected both specs");

      const [aliveResult, cappedResult] = await Promise.all([
        invokeSpec(aliveSpec),
        invokeSpec(cappedSpec),
      ]);

      expect(aliveResult).toBe("finished");
      expect(parseToolError(cappedResult)).toEqual({
        code: "MCP_CALL_FAILED",
        message: "Maximum total timeout exceeded",
      });
    },
    STDIO_TEST_TIMEOUT_MS,
  );
});
