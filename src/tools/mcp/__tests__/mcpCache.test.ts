import { afterEach, describe, expect, it } from "vitest";
import { getStorage } from "~/config/config.js";
import { createMcpToolset } from "~/tools/mcp/index.js";
import { mcpServerKey } from "~/tools/mcp/serverKey.js";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
import { clearConfiguredCache } from "~~/test/test-utils/services.js";

const servers: McpServerHandle[] = [];

function track(handle: McpServerHandle): McpServerHandle {
  servers.push(handle);
  return handle;
}

function countMethod(handle: McpServerHandle, method: string): number {
  return handle.methods.filter((entry) => entry === method).length;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  clearConfiguredCache(getStorage());
});

describe("MCP response caching and refresh", () => {
  it("bypasses fresh ttlMs entries across all four list calls on refresh()", async () => {
    const server = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        ttlMs: 60_000,
        tools: [{ name: "alpha" }],
        resources: [{ uri: "doc://one", name: "One" }],
        resourceTemplates: [{ uriTemplate: "doc://{id}", name: "Doc" }],
        prompts: [{ name: "greet" }],
      }),
    );

    const toolset = await createMcpToolset([
      { url: server.url, namespace: "docs", requestTimeoutMs: 5_000 },
    ]);
    try {
      const defsRef = toolset.definitions;
      const resRef = toolset.resources;
      const tplRef = toolset.resourceTemplates;
      const promptRef = toolset.prompts;

      expect(defsRef.map((d) => d.function.name)).toEqual(["docs__alpha"]);
      expect(resRef.map((r) => r.uri)).toEqual(["doc://one"]);
      expect(tplRef.map((t) => t.uriTemplate)).toEqual(["doc://{id}"]);
      expect(promptRef.map((p) => p.name)).toEqual(["greet"]);

      server.update({
        tools: [{ name: "beta" }],
        resources: [{ uri: "doc://two", name: "Two" }],
        resourceTemplates: [{ uriTemplate: "note://{id}", name: "Note" }],
        prompts: [{ name: "summarize" }],
      });

      await toolset.refresh();

      expect(defsRef.map((d) => d.function.name)).toEqual(["docs__beta"]);
      expect(resRef.map((r) => r.uri)).toEqual(["doc://two"]);
      expect(tplRef.map((t) => t.uriTemplate)).toEqual(["note://{id}"]);
      expect(promptRef.map((p) => p.name)).toEqual(["summarize"]);
      expect(countMethod(server, "tools/list")).toBe(2);
      expect(countMethod(server, "resources/list")).toBe(2);
      expect(countMethod(server, "resources/templates/list")).toBe(2);
      expect(countMethod(server, "prompts/list")).toBe(2);
    } finally {
      await toolset.close();
    }
  });

  it("honors cacheMode use, bypass, and refresh on readResource()", async () => {
    const server = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        ttlMs: 60_000,
        tools: [],
        resources: [{ uri: "doc://guide", name: "Guide" }],
        resourceContents: {
          "doc://guide": [{ uri: "doc://guide", text: "v1" }],
        },
      }),
    );

    const toolset = await createMcpToolset([{ url: server.url }]);
    try {
      expect((await toolset.readResource("doc://guide")).text).toBe("v1");
      expect(countMethod(server, "resources/read")).toBe(1);

      server.update({
        resourceContents: {
          "doc://guide": [{ uri: "doc://guide", text: "v2" }],
        },
      });

      // Default "use" returns the still-fresh cached body without hitting the wire.
      expect((await toolset.readResource("doc://guide")).text).toBe("v1");
      expect(countMethod(server, "resources/read")).toBe(1);

      // "bypass" hits the wire but does not overwrite the cached entry.
      expect(
        (await toolset.readResource("doc://guide", { cacheMode: "bypass" }))
          .text,
      ).toBe("v2");
      expect(countMethod(server, "resources/read")).toBe(2);
      expect(
        (await toolset.readResource("doc://guide", { cacheMode: "use" })).text,
      ).toBe("v1");
      expect(countMethod(server, "resources/read")).toBe(2);

      // "refresh" hits the wire and replaces the cached entry.
      server.update({
        resourceContents: {
          "doc://guide": [{ uri: "doc://guide", text: "v3" }],
        },
      });
      expect(
        (await toolset.readResource("doc://guide", { cacheMode: "refresh" }))
          .text,
      ).toBe("v3");
      expect(countMethod(server, "resources/read")).toBe(3);
      expect((await toolset.readResource("doc://guide")).text).toBe("v3");
      expect(countMethod(server, "resources/read")).toBe(3);
    } finally {
      await toolset.close();
    }
  });

  it("applies defaultTtlMs only when a server omits ttlMs", async () => {
    const legacy = track(
      await startMcpServer({
        tools: [],
        resources: [{ uri: "doc://a", name: "A" }],
        resourceContents: { "doc://a": [{ uri: "doc://a", text: "cached" }] },
      }),
    );
    const explicitZero = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        ttlMs: 0,
        tools: [],
        resources: [{ uri: "doc://b", name: "B" }],
        resourceContents: { "doc://b": [{ uri: "doc://b", text: "fresh" }] },
      }),
    );

    const toolset = await createMcpToolset([
      { url: legacy.url, namespace: "a", cache: { defaultTtlMs: 60_000 } },
      {
        url: explicitZero.url,
        namespace: "b",
        cache: { defaultTtlMs: 60_000 },
      },
    ]);
    try {
      await toolset.readResource("doc://a", { namespace: "a" });
      await toolset.readResource("doc://a", { namespace: "a" });
      expect(countMethod(legacy, "resources/read")).toBe(1);

      await toolset.readResource("doc://b", { namespace: "b" });
      await toolset.readResource("doc://b", { namespace: "b" });
      expect(countMethod(explicitZero, "resources/read")).toBe(2);
    } finally {
      await toolset.close();
    }
  });

  it("keeps response caching unshared by default and shares when useStorage is true", async () => {
    const server = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        ttlMs: 60_000,
        cacheScope: "public",
        tools: [{ name: "ping_tool" }],
      }),
    );

    const unshared1 = await createMcpToolset([{ url: server.url }]);
    await unshared1.close();
    const unshared2 = await createMcpToolset([{ url: server.url }]);
    await unshared2.close();
    expect(countMethod(server, "tools/list")).toBe(2);

    const shared1 = await createMcpToolset([
      {
        url: new URL(server.url),
        cache: { useStorage: true, partition: "alice" },
      },
    ]);
    await shared1.close();
    const shared2 = await createMcpToolset([
      { url: server.url, cache: { useStorage: true, partition: "bob" } },
    ]);
    await shared2.close();
    expect(countMethod(server, "tools/list")).toBe(3);
  });

  it("isolates private cacheScope entries by partition and isolates servers by endpoint", async () => {
    const first = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        serverName: "shared-name",
        ttlMs: 60_000,
        cacheScope: "private",
        tools: [{ name: "from_first" }],
      }),
    );
    const second = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        serverName: "shared-name",
        ttlMs: 60_000,
        cacheScope: "public",
        tools: [{ name: "from_second" }],
      }),
    );

    const alice = await createMcpToolset([
      { url: first.url, cache: { useStorage: true, partition: "alice" } },
    ]);
    await alice.close();

    first.update({ tools: [{ name: "from_first_bob" }] });
    const bob = await createMcpToolset([
      { url: first.url, cache: { useStorage: true, partition: "bob" } },
    ]);
    expect(bob.definitions.map((d) => d.function.name)).toEqual([
      "from_first_bob",
    ]);
    await bob.close();

    const aliceAgain = await createMcpToolset([
      { url: first.url, cache: { useStorage: true, partition: "alice" } },
    ]);
    expect(aliceAgain.definitions.map((d) => d.function.name)).toEqual([
      "from_first",
    ]);
    await aliceAgain.close();
    expect(countMethod(first, "tools/list")).toBe(2);

    // Distinct endpoint sharing the same self-reported serverInfo never collides.
    const other = await createMcpToolset([
      { url: second.url, cache: { useStorage: true, partition: "alice" } },
    ]);
    expect(other.definitions.map((d) => d.function.name)).toEqual([
      "from_second",
    ]);
    await other.close();
  });

  it("derives deterministic endpoint keys for HTTP and stdio configs", () => {
    expect(mcpServerKey({ url: "http://127.0.0.1:9000/mcp" })).toBe(
      mcpServerKey({ url: new URL("http://127.0.0.1:9000/mcp") }),
    );
    expect(mcpServerKey({ url: "http://127.0.0.1:9000/mcp" })).not.toBe(
      mcpServerKey({ url: "http://127.0.0.1:9001/mcp" }),
    );
    expect(mcpServerKey({ command: "node" })).toBe(
      mcpServerKey({ command: "node", args: [], cwd: "" }),
    );
    expect(mcpServerKey({ command: "node", args: ["a.js"] })).not.toBe(
      mcpServerKey({ command: "node", args: ["b.js"] }),
    );
    expect(mcpServerKey({ command: "node", cwd: "/tmp/a" })).not.toBe(
      mcpServerKey({ command: "node", cwd: "/tmp/b" }),
    );
  });
});
