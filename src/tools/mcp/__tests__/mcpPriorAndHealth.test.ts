import { afterEach, describe, expect, it } from "vitest";
import { cacheGet, cacheSet, getStorage } from "~/config/config.js";
import { createMcpToolset, type McpServerConfig } from "~/tools/mcp/index.js";
import { mcpServerKey, sha256Hex } from "~/tools/mcp/serverKey.js";
import { libLog, resetLibLogger } from "~~/test/test-utils/logger.js";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
import { clearConfiguredCache } from "~~/test/test-utils/services.js";
import { sleep } from "~~/test/test-utils/async";

const servers: McpServerHandle[] = [];

function track(handle: McpServerHandle): McpServerHandle {
  servers.push(handle);
  return handle;
}

function countMethod(handle: McpServerHandle, method: string): number {
  return handle.methods.filter((entry) => entry === method).length;
}

function priorKey(config: McpServerConfig): string {
  return `ai:mcp:prior:${sha256Hex(JSON.stringify([mcpServerKey(config), config.cache?.partition ?? ""]))}`;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  clearConfiguredCache(getStorage());
  resetLibLogger();
});

describe("MCP server protocol metadata (mcp.servers)", () => {
  it("reports modern and legacy protocol info, keeps it on refresh, and clears on close", async () => {
    const empty = await createMcpToolset([]);
    expect(empty.servers).toEqual([]);
    await empty.close();

    const modern = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        serverName: "modern-srv",
        instructions: "Use modern tools.",
        tools: [{ name: "m" }],
      }),
    );
    const legacy = track(
      await startMcpServer({
        serverName: "legacy-srv",
        tools: [{ name: "l" }],
      }),
    );

    const toolset = await createMcpToolset([
      { url: modern.url, namespace: "mod" },
      { url: legacy.url },
    ]);
    try {
      expect(toolset.servers).toHaveLength(2);
      expect(toolset.servers[0]).toMatchObject({
        namespace: "mod",
        era: "modern",
        protocolVersion: "2026-07-28",
        serverInfo: { name: "modern-srv", version: "0.0.1" },
        discover: {
          supportedVersions: ["2026-07-28"],
          instructions: "Use modern tools.",
        },
      });
      expect(toolset.servers[1]).toStrictEqual({
        era: "legacy",
        protocolVersion: "2025-06-18",
        serverInfo: { name: "legacy-srv", version: "0.0.1" },
      });
      expect("namespace" in toolset.servers[1]).toBe(false);
      expect("discover" in toolset.servers[1]).toBe(false);

      await toolset.refresh();
      expect(toolset.servers).toHaveLength(2);
    } finally {
      await toolset.close();
    }
    expect(toolset.servers).toEqual([]);
    expect(toolset.instructions).toEqual([]);
  });
});

describe("MCP prior discovery caching", () => {
  it("caches a modern DiscoverResult and skips server/discover on reconnect", async () => {
    const server = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        discoverTtlMs: 60_000,
        instructions: "Cached guide.",
        tools: [{ name: "run" }],
      }),
    );
    const config: McpServerConfig = {
      url: server.url,
      namespace: "svc",
      cache: { priorDiscovery: true, partition: "tenant-1" },
    };

    const first = await createMcpToolset([config]);
    await first.close();
    expect(countMethod(server, "server/discover")).toBe(1);

    const second = await createMcpToolset([config]);
    expect(countMethod(server, "server/discover")).toBe(1);
    expect(second.instructions).toEqual([
      { namespace: "svc", instructions: "Cached guide." },
    ]);
    expect(second.servers[0]?.era).toBe("modern");
    await second.close();

    // A different partition does not reuse tenant-1's cached verdict.
    const otherTenant = await createMcpToolset([
      {
        ...config,
        cache: { priorDiscovery: true, partition: "tenant-2" },
      },
    ]);
    expect(countMethod(server, "server/discover")).toBe(2);
    await otherTenant.close();
  });

  it("respects discover ttlMs 0 and modernTtlMs caps", async () => {
    const server = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        discoverTtlMs: 60_000,
        tools: [],
      }),
    );
    const cfg: McpServerConfig = {
      url: server.url,
      cache: { priorDiscovery: true },
    };

    const first = await createMcpToolset([cfg]);
    await first.close();
    expect(await cacheGet(priorKey(cfg))).not.toBeNull();

    // modernTtlMs: 0 deletes any prior entry and skips caching.
    clearConfiguredCache(getStorage());
    await cacheSet(priorKey(cfg), "placeholder", 60_000);
    const zeroCap = await createMcpToolset([
      { url: server.url, cache: { priorDiscovery: { modernTtlMs: 0 } } },
    ]);
    await zeroCap.close();
    expect(await cacheGet(priorKey(cfg))).toBeNull();

    // Server ttlMs: 0 deletes any prior entry and is never cached.
    server.update({ discoverTtlMs: 0 });
    const zeroServer = await createMcpToolset([cfg]);
    await zeroServer.close();
    expect(await cacheGet(priorKey(cfg))).toBeNull();

    // Short modernTtlMs caps a longer server ttlMs and expires cleanly.
    server.update({ discoverTtlMs: 60_000 });
    const before = countMethod(server, "server/discover");
    const capped = await createMcpToolset([
      { url: server.url, cache: { priorDiscovery: { modernTtlMs: 80 } } },
    ]);
    await capped.close();
    await sleep(110);
    const afterExpiry = await createMcpToolset([cfg]);
    await afterExpiry.close();
    expect(countMethod(server, "server/discover")).toBe(before + 2);
  });

  it("caches legacy verdicts without extending their TTL on hit and skips when legacyTtlMs is 0", async () => {
    const server = track(await startMcpServer({ tools: [] }));
    const cfg: McpServerConfig = {
      url: server.url,
      cache: { priorDiscovery: { legacyTtlMs: 120 } },
    };

    const first = await createMcpToolset([cfg]);
    await first.close();
    expect(countMethod(server, "server/discover")).toBe(1);

    await sleep(40);
    const second = await createMcpToolset([cfg]);
    await second.close();
    // Skipped the probe and must not reset the original 120ms TTL.
    expect(countMethod(server, "server/discover")).toBe(1);

    await sleep(100);
    const third = await createMcpToolset([cfg]);
    await third.close();
    expect(countMethod(server, "server/discover")).toBe(2);

    clearConfiguredCache(getStorage());
    const disabled = await createMcpToolset([
      { url: server.url, cache: { priorDiscovery: { legacyTtlMs: 0 } } },
    ]);
    await disabled.close();
    expect(await cacheGet(priorKey(cfg))).toBeNull();
  });

  it("ignores priorDiscovery in legacy mode and enforces pinned versions", async () => {
    const modern = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        discoverTtlMs: 60_000,
        tools: [],
      }),
    );
    const legacyModeCfg: McpServerConfig = {
      url: modern.url,
      versionNegotiation: { mode: "legacy" },
      cache: { priorDiscovery: true },
    };
    const legacyMode = await createMcpToolset([legacyModeCfg]);
    await legacyMode.close();
    expect(countMethod(modern, "server/discover")).toBe(0);
    expect(await cacheGet(priorKey(legacyModeCfg))).toBeNull();

    // Seed a cached legacy verdict; a pinned 2026-07-28 connect must ignore it and probe.
    await cacheSet(
      priorKey(legacyModeCfg),
      JSON.stringify({ kind: "legacy" }),
      60_000,
    );
    const pinnedCfg: McpServerConfig = {
      url: modern.url,
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      cache: { priorDiscovery: true },
    };
    const pinned1 = await createMcpToolset([pinnedCfg]);
    expect(pinned1.servers[0]?.era).toBe("modern");
    await pinned1.close();
    expect(countMethod(modern, "server/discover")).toBe(1);

    // The fresh modern verdict now matches the pin and skips the second probe.
    const pinned2 = await createMcpToolset([pinnedCfg]);
    await pinned2.close();
    expect(countMethod(modern, "server/discover")).toBe(1);

    // Omitting `mode` inside versionNegotiation resolves to SDK default "legacy".
    const implicitLegacy = await createMcpToolset([
      {
        url: modern.url,
        versionNegotiation: {},
        cache: { priorDiscovery: true },
      },
    ]);
    await implicitLegacy.close();
    expect(countMethod(modern, "server/discover")).toBe(1);
  });

  it("clears corrupt or invalid prior entries and retries when connect or first read fails", async () => {
    const server = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        discoverTtlMs: 60_000,
        instructions: "modern hint",
        tools: [{ name: "t" }],
      }),
    );
    const cfg: McpServerConfig = {
      url: server.url,
      namespace: "srv",
      cache: { priorDiscovery: true },
    };

    for (const bad of [
      "{not-json",
      "null",
      JSON.stringify({ kind: "legacy", discover: {} }),
      JSON.stringify({ kind: "modern" }),
      JSON.stringify({ kind: "unknown" }),
    ]) {
      await cacheSet(priorKey(cfg), bad, 60_000);
      const t = await createMcpToolset([cfg]);
      await t.close();
    }
    expect(countMethod(server, "server/discover")).toBe(5);
    expect(libLog.warn).toHaveBeenCalled();

    // Passes shallow parse, fails SDK validatePrior inside connect() -> retries once.
    await cacheSet(
      priorKey(cfg),
      JSON.stringify({
        kind: "modern",
        discover: { supportedVersions: ["2026-07-28"] },
      }),
      60_000,
    );
    const recoveredConnect = await createMcpToolset([cfg]);
    expect(recoveredConnect.servers[0]?.era).toBe("modern");
    await recoveredConnect.close();
    expect(countMethod(server, "server/discover")).toBe(6);

    // Downgrade server to 2025-06-18 while the modern prior is still cached.
    server.update({
      protocolVersion: "2025-06-18",
      rejectModernVersion: true,
      instructions: "legacy hint",
    });
    const downgraded = await createMcpToolset([cfg]);
    try {
      expect(downgraded.servers[0]?.era).toBe("legacy");
      expect(downgraded.instructions).toEqual([
        { namespace: "srv", instructions: "legacy hint" },
      ]);
      expect(await cacheGet(priorKey(cfg))).toBe(
        JSON.stringify({ kind: "legacy" }),
      );
    } finally {
      await downgraded.close();
    }
  });
});

describe("MCP era-aware checkHealth()", () => {
  it("uses server/discover on modern servers, ping on legacy servers, and handles filters and errors", async () => {
    const empty = await createMcpToolset([]);
    expect(await empty.checkHealth()).toEqual([]);
    await expect(empty.checkHealth({ namespace: "missing" })).rejects.toThrow(
      'No connected MCP server matches namespace "missing".',
    );
    await empty.close();

    const modern = track(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        tools: [],
      }),
    );
    const legacy = track(await startMcpServer({ tools: [] }));

    const toolset = await createMcpToolset([
      { url: modern.url, namespace: "mod" },
      { url: legacy.url },
    ]);
    try {
      const results = await toolset.checkHealth();
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({
        namespace: "mod",
        ok: true,
        probe: "discover",
      });
      expect(results[0]?.latencyMs).toBeGreaterThanOrEqual(0);
      expect(results[1]).toMatchObject({ ok: true, probe: "ping" });
      expect("namespace" in results[1]).toBe(false);
      expect(countMethod(modern, "ping")).toBe(0);
      expect(countMethod(modern, "server/discover")).toBe(2);
      expect(countMethod(legacy, "ping")).toBe(1);

      const single = await toolset.checkHealth({ namespace: "mod" });
      expect(single).toHaveLength(1);
      expect(single[0]?.namespace).toBe("mod");

      modern.update({ failDiscover: true });
      legacy.update({ failPing: true });
      const failed = await toolset.checkHealth();
      expect(failed[0]?.ok).toBe(false);
      expect(failed[0]?.probe).toBe("discover");
      expect(failed[0]?.error).toContain("discover failed");
      expect(failed[1]?.ok).toBe(false);
      expect(failed[1]?.probe).toBe("ping");
      expect(failed[1]?.error).toContain("ping failed");

      modern.update({ failDiscover: false, pingDelayMs: 500 });
      const controller = new AbortController();
      setTimeout(() => {
        controller.abort(new Error("cancelled by test"));
      }, 30);
      const aborted = await toolset.checkHealth({
        namespace: "mod",
        signal: controller.signal,
      });
      expect(aborted[0]?.ok).toBe(false);
      expect(aborted[0]?.error).toContain("cancelled by test");

      await expect(toolset.checkHealth({ namespace: "nope" })).rejects.toThrow(
        'No connected MCP server matches namespace "nope".',
      );
    } finally {
      await toolset.close();
    }
  });
});
