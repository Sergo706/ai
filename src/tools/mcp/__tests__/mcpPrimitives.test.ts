import { afterEach, describe, expect, it } from "vitest";
import { createAgent } from "~/agents/createAgent.js";
import { createMcpToolset, type McpToolset } from "~/tools/mcp/index.js";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
import {
  createStdioMcpFixture,
  type McpStdioFixtureHandle,
} from "~~/test/test-utils/mcpStdioServer.js";
import { parseToolError } from "~~/test/test-utils/tools.js";

const STDIO_TEST_TIMEOUT_MS = 15_000;

const servers: McpServerHandle[] = [];
const stdioFixtures: McpStdioFixtureHandle[] = [];
const toolsets: McpToolset[] = [];

async function spawnHttp(
  options: Parameters<typeof startMcpServer>[0],
): Promise<McpServerHandle> {
  const handle = await startMcpServer(options);
  servers.push(handle);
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

async function invokeSpec(spec: McpToolset["specs"][number]): Promise<unknown> {
  return spec.make({ userId: "u-1" })(
    {},
    {
      toolCallId: "call-1",
      signal: new AbortController().signal,
      callIndex: 1,
      callTotal: 1,
    },
  );
}

afterEach(async () => {
  await Promise.allSettled(toolsets.splice(0).map((t) => t.close()));
  await Promise.allSettled(servers.splice(0).map((s) => s.close()));
  for (const fixture of stdioFixtures.splice(0)) {
    fixture.cleanup();
  }
});

describe("MCP primitives, timeouts, and elicitation", () => {
  it("exposes empty primitives and rejects lookups when given zero servers", async () => {
    const toolset = await connect([]);

    expect(toolset.resources).toEqual([]);
    expect(toolset.resourceTemplates).toEqual([]);
    expect(toolset.prompts).toEqual([]);

    await expect(toolset.readResource("file:///none.txt")).rejects.toThrow(
      'No connected MCP server supports resources for URI "file:///none.txt".',
    );
    await expect(toolset.getPrompt("missing")).rejects.toThrow(
      'MCP prompt "missing" was not found on any connected server.',
    );
  });

  it("enforces per-server requestTimeoutMs on slow HTTP calls and succeeds within budget", async () => {
    const slow = await spawnHttp({
      tools: [{ name: "slow_op", result: "eventually" }],
      callDelayMs: 300,
    });
    const fast = await spawnHttp({
      tools: [{ name: "fast_op", result: "quick" }],
      callDelayMs: 15,
    });

    const toolset = await connect([
      { url: slow.url, namespace: "slow", requestTimeoutMs: 60 },
      { url: fast.url, namespace: "fast", requestTimeoutMs: 2_000 },
    ]);

    const slowSpec = toolset.specs.find((s) => s.name === "slow__slow_op");
    const fastSpec = toolset.specs.find((s) => s.name === "fast__fast_op");
    if (!slowSpec || !fastSpec) throw new Error("Expected both tool specs");

    const timedOut = await invokeSpec(slowSpec);
    expect(parseToolError(timedOut)).toEqual({
      code: "MCP_CALL_FAILED",
      message: expect.stringContaining("timed out"),
    });

    const succeeded = await invokeSpec(fastSpec);
    expect(succeeded).toBe("quick");
  });

  it(
    "enforces per-server requestTimeoutMs on slow stdio tool calls",
    async () => {
      const fixture = spawnStdio({
        namespace: "slowstdio",
        tools: [{ name: "crawl", result: "done" }],
        callDelayMs: 3_200,
        requestTimeoutMs: 2_500,
      });

      const toolset = await connect([fixture.config]);
      const spec = toolset.specs[0];
      const result = await invokeSpec(spec);

      expect(parseToolError(result)).toEqual({
        code: "MCP_CALL_FAILED",
        message: expect.stringContaining("timed out"),
      });
    },
    STDIO_TEST_TIMEOUT_MS,
  );

  it("skips resource and prompt RPCs on tool-only servers and normalizes empty tool errors", async () => {
    const server = await spawnHttp({
      tools: [
        { name: "ping", result: "pong" },
        { name: "empty_err", isError: true, content: [] },
      ],
    });
    const toolset = await connect([
      { url: server.url, namespace: "toolsOnly" },
    ]);
    expect(toolset.resources).toEqual([]);
    expect(toolset.resourceTemplates).toEqual([]);
    expect(toolset.prompts).toEqual([]);
    expect(server.methods).not.toContain("resources/list");
    expect(server.methods).not.toContain("resources/templates/list");
    expect(server.methods).not.toContain("prompts/list");
    await expect(toolset.readResource("file:///any.txt")).rejects.toThrow(
      'No connected MCP server supports resources for URI "file:///any.txt".',
    );
    const errSpec = toolset.specs.find(
      (s) => s.name === "toolsOnly__empty_err",
    );
    if (!errSpec) throw new Error("Expected empty_err spec");
    expect(parseToolError(await invokeSpec(errSpec))).toEqual({
      code: "MCP_TOOL_ERROR",
      message: "The MCP tool reported an error.",
    });
  });

  it("paginates resources and templates, parses binary blobs, and reads dynamic template URIs", async () => {
    const readmeUri = "file:///docs/readme.md";
    const csvUri = "file:///data/metrics.csv";
    const csvBase64 = Buffer.from("name,score\nalice,42\n", "utf8").toString(
      "base64",
    );

    const server = await spawnHttp({
      tools: [{ name: "noop", result: "ok" }],
      pageSize: 1,
      resources: [
        { uri: readmeUri, name: "readme.md", mimeType: "text/markdown" },
        { uri: csvUri, name: "metrics.csv", mimeType: "text/csv" },
      ],
      resourceTemplates: [
        { uriTemplate: "repo://{owner}/{name}", name: "repo" },
        { uriTemplate: "issue://{id}", name: "issue" },
      ],
      resourceContents: {
        [readmeUri]: [
          { uri: readmeUri, mimeType: "text/markdown", text: "# Hello MCP" },
        ],
        [csvUri]: [{ uri: csvUri, mimeType: "text/csv", blob: csvBase64 }],
        "repo://riavzon/ai": [
          {
            uri: "repo://riavzon/ai",
            mimeType: "text/plain",
            text: "Repository summary",
          },
        ],
      },
    });

    const toolset = await connect([{ url: server.url, namespace: "docs" }]);

    expect(toolset.resources).toEqual([
      {
        uri: readmeUri,
        name: "readme.md",
        mimeType: "text/markdown",
        namespace: "docs",
      },
      {
        uri: csvUri,
        name: "metrics.csv",
        mimeType: "text/csv",
        namespace: "docs",
      },
    ]);
    expect(toolset.resourceTemplates).toEqual([
      { uriTemplate: "repo://{owner}/{name}", name: "repo", namespace: "docs" },
      { uriTemplate: "issue://{id}", name: "issue", namespace: "docs" },
    ]);

    const readme = await toolset.readResource(readmeUri);
    expect(readme).toEqual({
      uri: readmeUri,
      namespace: "docs",
      contents: [
        { uri: readmeUri, mimeType: "text/markdown", text: "# Hello MCP" },
      ],
      text: "# Hello MCP",
    });

    const csv = await toolset.readResource(csvUri);
    expect(csv.namespace).toBe("docs");
    expect(csv.text).toContain('<file name="metrics.csv">');
    expect(csv.text).toContain("alice");

    const dynamic = await toolset.readResource("repo://riavzon/ai");
    expect(dynamic.text).toBe("Repository summary");
    expect(dynamic.namespace).toBe("docs");
  });

  it("handles missing resources/templates/list (-32601) gracefully and rethrows other template errors", async () => {
    const noTemplates = await spawnHttp({
      tools: [],
      resources: [{ uri: "file:///only.txt", name: "only.txt" }],
      resourceContents: {
        "file:///only.txt": [{ uri: "file:///only.txt", text: "only-text" }],
      },
      omitResourceTemplatesMethod: true,
    });

    const toolset = await connect([{ url: noTemplates.url }]);
    expect(toolset.resources).toEqual([
      { uri: "file:///only.txt", name: "only.txt" },
    ]);
    expect(toolset.resourceTemplates).toEqual([]);
    const only = await toolset.readResource("file:///only.txt");
    expect(only.text).toBe("only-text");
    expect("namespace" in only).toBe(false);

    const brokenTemplates = await spawnHttp({
      tools: [],
      resources: [{ uri: "file:///broken.txt", name: "broken.txt" }],
      failResourceTemplatesWith: {
        code: -32000,
        message: "Templates exploded",
      },
    });

    await expect(connect([{ url: brokenTemplates.url }])).rejects.toThrow(
      "Templates exploded",
    );
  });

  it("disambiguates resources across servers by namespace and errors on ambiguity or unknown namespace", async () => {
    const first = await spawnHttp({
      tools: [],
      resources: [{ uri: "file:///s.txt", name: "s.txt" }],
      resourceContents: {
        "file:///s.txt": [{ uri: "file:///s.txt", text: "from-a" }],
        "file:///dyn/1": [{ uri: "file:///dyn/1", text: "dyn-a" }],
      },
    });
    const second = await spawnHttp({
      tools: [],
      resources: [{ uri: "file:///s.txt", name: "s.txt" }],
      resourceContents: {
        "file:///s.txt": [{ uri: "file:///s.txt", text: "from-b" }],
        "file:///dyn/1": [{ uri: "file:///dyn/1", text: "dyn-b" }],
      },
    });
    const toolset = await connect([
      { url: first.url, namespace: "alpha" },
      { url: second.url, namespace: "beta" },
    ]);
    await expect(toolset.readResource("file:///s.txt")).rejects.toThrow(
      'Multiple MCP servers advertise resource "file:///s.txt"; pass { namespace } to disambiguate.',
    );
    await expect(toolset.readResource("file:///dyn/1")).rejects.toThrow(
      'Multiple MCP servers support resources and none explicitly lists "file:///dyn/1"; pass { namespace } to select a server.',
    );
    await expect(
      toolset.readResource("file:///s.txt", { namespace: "missing" }),
    ).rejects.toThrow('No connected MCP server matches namespace "missing".');
    const fromB = await toolset.readResource("file:///s.txt", {
      namespace: "beta",
    });
    expect(fromB).toMatchObject({ text: "from-b", namespace: "beta" });
  });

  it("discovers paginated prompts, renders OpenAI chatMessages, and disambiguates by namespace", async () => {
    const pixelPng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    const primary = await spawnHttp({
      tools: [],
      pageSize: 1,
      prompts: [
        {
          name: "review",
          description: "Code review template",
          arguments: [{ name: "file", required: true }],
        },
        { name: "shared_prompt" },
      ],
      promptResults: {
        review: {
          description: "Rendered review",
          messages: [
            {
              role: "user",
              content: { type: "text", text: "Review {{file}}" },
            },
            {
              role: "assistant",
              content: { type: "text", text: "Sure, checking now." },
            },
            {
              role: "user",
              content: { type: "image", data: pixelPng, mimeType: "image/png" },
            },
            {
              role: "user",
              content: {
                type: "resource",
                resource: {
                  uri: "file:///snippet.ts",
                  text: "export const x = 1;",
                },
              },
            },
          ],
        },
        shared_prompt: {
          messages: [
            { role: "user", content: { type: "text", text: "from-primary" } },
          ],
        },
      },
    });

    const secondary = await spawnHttp({
      tools: [],
      prompts: [{ name: "shared_prompt" }, { name: "solo_prompt" }],
      promptResults: {
        shared_prompt: {
          messages: [
            { role: "user", content: { type: "text", text: "from-secondary" } },
          ],
        },
        solo_prompt: {
          messages: [
            { role: "user", content: { type: "text", text: "from-solo" } },
          ],
        },
      },
    });

    const toolset = await connect([
      { url: primary.url, namespace: "code" },
      { url: secondary.url },
    ]);

    expect(
      toolset.prompts.map((p) => ({ name: p.name, namespace: p.namespace })),
    ).toEqual([
      { name: "review", namespace: "code" },
      { name: "shared_prompt", namespace: "code" },
      { name: "shared_prompt", namespace: undefined },
      { name: "solo_prompt", namespace: undefined },
    ]);

    const solo = await toolset.getPrompt("solo_prompt");
    expect(solo.namespace).toBeUndefined();
    expect(solo.chatMessages).toEqual([{ role: "user", content: "from-solo" }]);

    const rendered = await toolset.getPrompt("review", { file: "agent.ts" });
    expect(rendered.name).toBe("review");
    expect(rendered.namespace).toBe("code");
    expect(rendered.description).toBe("Rendered review");
    expect(rendered.chatMessages).toEqual([
      { role: "user", content: "Review agent.ts" },
      { role: "assistant", content: "Sure, checking now." },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${pixelPng}` },
          },
        ],
      },
      { role: "user", content: "export const x = 1;" },
    ]);

    await expect(toolset.getPrompt("shared_prompt")).rejects.toThrow(
      'Multiple MCP servers advertise prompt "shared_prompt"; pass { namespace } to disambiguate.',
    );
    await expect(toolset.getPrompt("unknown_prompt")).rejects.toThrow(
      'MCP prompt "unknown_prompt" was not found on any connected server.',
    );

    const fromCode = await toolset.getPrompt("shared_prompt", undefined, {
      namespace: "code",
    });
    expect(fromCode.description).toBeUndefined();
    expect(fromCode.chatMessages).toEqual([
      { role: "user", content: "from-primary" },
    ]);
  });

  it(
    "refreshes resources and prompts in place over stdio and clears them on close",
    async () => {
      const fixture = spawnStdio({
        namespace: "local",
        tools: [{ name: "status", result: "ok" }],
        resources: [{ uri: "file:///v1.txt", name: "v1.txt" }],
        prompts: [{ name: "p1" }],
      });

      const toolset = await connect([fixture.config]);
      const resourcesRef = toolset.resources;
      const promptsRef = toolset.prompts;

      expect(resourcesRef.map((r) => r.uri)).toEqual(["file:///v1.txt"]);
      expect(promptsRef.map((p) => p.name)).toEqual(["p1"]);

      fixture.setResources([{ uri: "file:///v2.txt", name: "v2.txt" }]);
      fixture.setPrompts([{ name: "p2" }, { name: "p3" }]);
      await toolset.refresh();

      expect(toolset.resources).toBe(resourcesRef);
      expect(toolset.prompts).toBe(promptsRef);
      expect(resourcesRef.map((r) => r.uri)).toEqual(["file:///v2.txt"]);
      expect(promptsRef.map((p) => p.name)).toEqual(["p2", "p3"]);

      await toolset.close();
      expect(resourcesRef).toEqual([]);
      expect(toolset.resourceTemplates).toEqual([]);
      expect(promptsRef).toEqual([]);
    },
    STDIO_TEST_TIMEOUT_MS,
  );

  it(
    "handles server-initiated form and url elicitation over stdio",
    async () => {
      const receivedFormCalls: {
        message: string;
        namespace?: string;
        aborted: boolean;
      }[] = [];

      const formFixture = spawnStdio({
        namespace: "deploy",
        tools: [{ name: "promote" }],
        elicitOnCall: {
          mode: "form",
          message: "Confirm production deploy?",
          requestedSchema: {
            type: "object",
            properties: { confirmed: { type: "boolean" } },
            required: ["confirmed"],
          },
        },
        onElicit: (params, ctx) => {
          receivedFormCalls.push({
            message: params.message,
            namespace: ctx.namespace,
            aborted: ctx.signal.aborted,
          });
          return { action: "accept", content: { confirmed: true } };
        },
      });

      const urlFixture = spawnStdio({
        tools: [{ name: "authorize" }],
        elicitOnCall: {
          mode: "url",
          message: "Complete OAuth in browser",
          url: "https://auth.example.com/consent",
          elicitationId: "elicit-auth-1",
        },
        onElicit: {
          modes: ["url"],
          handler: () => ({ action: "decline" }),
        },
      });

      const defaultModesFixture = spawnStdio({
        tools: [{ name: "ping", result: "ok" }],
        onElicit: {
          modes: [],
          handler: () => ({ action: "cancel" }),
        },
      });

      const toolset = await connect([
        formFixture.config,
        urlFixture.config,
        defaultModesFixture.config,
      ]);

      const readInitCaps = (f: McpStdioFixtureHandle): unknown =>
        f.readLog().requests.find((r) => r.method === "initialize")?.params
          ?.capabilities;
      expect(readInitCaps(formFixture)).toEqual({ elicitation: { form: {} } });
      expect(readInitCaps(urlFixture)).toEqual({ elicitation: { url: {} } });
      expect(readInitCaps(defaultModesFixture)).toEqual({
        elicitation: { form: {} },
      });

      const promoteSpec = toolset.specs.find(
        (s) => s.name === "deploy__promote",
      );
      const authSpec = toolset.specs.find((s) => s.name === "authorize");
      if (!promoteSpec || !authSpec)
        throw new Error("Expected elicitation tool specs");

      const promoteResult = await invokeSpec(promoteSpec);
      expect(promoteResult).toEqual({
        action: "accept",
        content: { confirmed: true },
      });
      expect(receivedFormCalls).toEqual([
        {
          message: "Confirm production deploy?",
          namespace: "deploy",
          aborted: false,
        },
      ]);

      expect(await invokeSpec(authSpec)).toEqual({ action: "decline" });
    },
    STDIO_TEST_TIMEOUT_MS,
  );

  it("exposes agent.mcp when tools.mcp is configured and omits it otherwise", async () => {
    const server = await spawnHttp({
      tools: [{ name: "hello", result: "world" }],
      resources: [{ uri: "file:///guide.md", name: "guide.md" }],
      resourceContents: {
        "file:///guide.md": [{ uri: "file:///guide.md", text: "Guide body" }],
      },
      prompts: [{ name: "greet" }],
      promptResults: {
        greet: {
          messages: [{ role: "user", content: { type: "text", text: "Hi!" } }],
        },
      },
    });

    const withMcp = await createAgent({
      model: { model: "gpt-4o-mini" },
      systemInstructions: "Test agent.",
      tools: { mcp: [{ url: server.url, namespace: "kb" }] },
    });
    try {
      expect(withMcp.mcp?.resources.map((r) => r.uri)).toEqual([
        "file:///guide.md",
      ]);
      expect(withMcp.mcp?.prompts.map((p) => p.name)).toEqual(["greet"]);
      expect((await withMcp.mcp?.readResource("file:///guide.md"))?.text).toBe(
        "Guide body",
      );
      expect((await withMcp.mcp?.getPrompt("greet"))?.chatMessages).toEqual([
        { role: "user", content: "Hi!" },
      ]);
    } finally {
      await withMcp.close();
    }
    const withoutMcp = await createAgent({
      model: { model: "gpt-4o-mini" },
      systemInstructions: "Test agent.",
    });
    try {
      expect(withoutMcp.mcp).toBeUndefined();
    } finally {
      await withoutMcp.close();
    }
  });
});
