import { afterEach, describe, expect, it } from "vitest";
import { INTEGRATION_REDIS_URL } from "~~/test/integration.setup";
import { loadConfig, type LoadedConfig } from "~~/test/test-utils/config";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer";
import { flushRedis } from "~~/test/test-utils/services";

const servers: McpServerHandle[] = [];
const configs: LoadedConfig[] = [];

function trackServer(handle: McpServerHandle): McpServerHandle {
  servers.push(handle);
  return handle;
}

async function bootRedisConfig(): Promise<LoadedConfig> {
  const env = await loadConfig({
    dialect: "sqlite",
    redisUrl: INTEGRATION_REDIS_URL,
  });
  configs.push(env);
  if (env.redis !== undefined) {
    await flushRedis(env.redis);
  }
  return env;
}

function countMethod(handle: McpServerHandle, method: string): number {
  return handle.methods.filter((entry) => entry === method).length;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const env of configs.splice(0)) {
    if (env.redis?.status === "ready") {
      await flushRedis(env.redis);
    }
    await env.cleanup();
  }
});

describe("MCP Redis response cache (real Redis)", () => {
  it("persists entries, clamps TTLs, drops corrupt JSON, evicts safely, and preserves monotonic stamps on clear()", async () => {
    const env = await bootRedisConfig();
    const redis = env.redis;
    if (redis === undefined) {
      throw new Error("Expected a real Redis client from loadConfig");
    }

    const { mcpClient } = await import("~/tools/mcp/peers.js");
    const { resolveResponseCacheStore } =
      await import("~/tools/mcp/responseCache.js");
    const peer = await mcpClient();

    expect(
      resolveResponseCacheStore({ url: "http://127.0.0.1:1/mcp" }, peer),
    ).toBeUndefined();

    const storeA = resolveResponseCacheStore(
      { url: "http://127.0.0.1:1/mcp", cache: { useStorage: true } },
      peer,
    );
    const storeB = resolveResponseCacheStore(
      { url: "http://127.0.0.1:2/mcp", cache: { useStorage: true } },
      peer,
    );
    if (storeA === undefined || storeB === undefined) {
      throw new Error("Expected Redis response cache stores");
    }

    expect(await storeA.get({ method: "tools/list" })).toBeUndefined();

    const now = Date.now();
    const s1 = await storeA.set(
      { method: "tools/list" },
      { value: '{"tools":[]}', expiresAt: now + 30_000, scope: "public" },
    );
    const s2 = await storeA.set(
      { method: "resources/read", params: "doc://expired" },
      { value: '{"contents":[]}', expiresAt: now - 500, scope: "private" },
    );
    const s3 = await storeA.set(
      { method: "resources/read", params: "doc://huge" },
      { value: '{"contents":[]}', expiresAt: now + 200_000_000 },
    );
    const s4 = await storeA.set(
      { method: "prompts/list", partition: "p1" },
      { value: '{"prompts":[]}' },
    );
    expect([s1, s2, s3, s4]).toEqual([1, 2, 3, 4]);

    expect(await storeA.get({ method: "tools/list" })).toStrictEqual({
      value: '{"tools":[]}',
      stamp: 1,
      expiresAt: now + 30_000,
      scope: "public",
    });
    expect(
      await storeA.get({ method: "prompts/list", partition: "p1" }),
    ).toStrictEqual({
      value: '{"prompts":[]}',
      stamp: 4,
    });

    const entryKeys = await redis.keys("ai:mcp:cache:*:entry:*");
    const ttlByMethod: number[] = [];
    for (const key of entryKeys) {
      ttlByMethod.push(await redis.ttl(key));
    }
    ttlByMethod.sort((a, b) => a - b);
    expect(ttlByMethod[0]).toBe(1);
    expect(ttlByMethod[1]).toBeGreaterThanOrEqual(25);
    expect(ttlByMethod[1]).toBeLessThanOrEqual(30);
    expect(ttlByMethod[2]).toBeGreaterThanOrEqual(295);
    expect(ttlByMethod[2]).toBeLessThanOrEqual(300);
    expect(ttlByMethod[3]).toBeGreaterThanOrEqual(86_395);
    expect(ttlByMethod[3]).toBeLessThanOrEqual(86_400);

    // Corrupt and wrong-shape Redis payloads return undefined and are deleted.
    const beforeCorruptKeys = await redis.keys("ai:mcp:cache:*:entry:*");
    await storeA.set(
      { method: "resources/read", params: "doc://corrupt" },
      { value: "ok", expiresAt: Date.now() + 30_000 },
    );
    const corruptKey = (await redis.keys("ai:mcp:cache:*:entry:*")).find(
      (k) => !beforeCorruptKeys.includes(k),
    );
    if (corruptKey === undefined) throw new Error("Missing corruptKey");
    for (const corrupt of [
      "{not-json",
      "null",
      JSON.stringify({ value: 1, stamp: "x" }),
    ]) {
      await redis.set(corruptKey, corrupt);
      expect(
        await storeA.get({ method: "resources/read", params: "doc://corrupt" }),
      ).toBeUndefined();
      expect(await redis.exists(corruptKey)).toBe(0);
    }

    // delete() removes only the targeted entry.
    await storeA.delete({ method: "prompts/list", partition: "p1" });
    expect(
      await storeA.get({ method: "prompts/list", partition: "p1" }),
    ).toBeUndefined();
    expect(await storeA.get({ method: "tools/list" })).toMatchObject({
      stamp: 1,
    });

    // evict(method) uses base64url (so "*" is literal, never a wildcard) and spans >1 SCAN page.
    await storeA.set({ method: "custom/*" }, { value: '{"a":1}' });
    await storeA.set({ method: "custom/other" }, { value: '{"b":2}' });
    await storeA.evict("custom/*");
    expect(await storeA.get({ method: "custom/*" })).toBeUndefined();
    expect(await storeA.get({ method: "custom/other" })).toMatchObject({
      value: '{"b":2}',
    });

    for (let i = 0; i < 105; i += 1) {
      await storeA.set(
        { method: "bulk/read", params: `doc://${String(i)}` },
        { value: `{"i":${String(i)}}`, expiresAt: Date.now() + 30_000 },
      );
    }
    await storeA.evict("bulk/read");
    expect(
      await storeA.get({ method: "bulk/read", params: "doc://0" }),
    ).toBeUndefined();
    expect(
      await storeA.get({ method: "bulk/read", params: "doc://104" }),
    ).toBeUndefined();

    // clear() removes only storeA's entries and keeps storeA's stamp strictly increasing.
    await storeB.set({ method: "tools/list" }, { value: '{"other":true}' });
    const beforeClearStamp = await storeA.set(
      { method: "tools/list" },
      { value: '{"v":2}' },
    );
    await storeA.clear();
    expect(await storeA.get({ method: "tools/list" })).toBeUndefined();
    expect(await storeB.get({ method: "tools/list" })).toMatchObject({
      value: '{"other":true}',
    });
    const afterClearStamp = await storeA.set(
      { method: "tools/list" },
      { value: '{"v":3}' },
    );
    expect(afterClearStamp).toBe(beforeClearStamp + 1);
  });

  it("shares response cache and prior discovery across separate configured processes via real Redis", async () => {
    const server = trackServer(
      await startMcpServer({
        protocolVersion: "2026-07-28",
        discoverTtlMs: 60_000,
        ttlMs: 60_000,
        cacheScope: "public",
        tools: [{ name: "v1" }],
      }),
    );

    await bootRedisConfig();
    const { createMcpToolset: createFirst } =
      await import("~/tools/mcp/index.js");
    const first = await createFirst([
      {
        url: server.url,
        namespace: "svc",
        cache: { useStorage: true, priorDiscovery: true, partition: "alice" },
      },
    ]);
    await first.close();
    expect(countMethod(server, "server/discover")).toBe(1);
    expect(countMethod(server, "tools/list")).toBe(1);

    // Boot a brand-new module registry (like a second replica) sharing the same Redis.
    const secondEnv = await loadConfig({
      dialect: "sqlite",
      redisUrl: INTEGRATION_REDIS_URL,
    });
    configs.push(secondEnv);
    const { createMcpToolset: createSecond } =
      await import("~/tools/mcp/index.js");
    const second = await createSecond([
      {
        url: server.url,
        namespace: "svc",
        cache: { useStorage: true, priorDiscovery: true, partition: "alice" },
      },
    ]);
    expect(countMethod(server, "server/discover")).toBe(1);
    expect(countMethod(server, "tools/list")).toBe(1);
    expect(second.definitions.map((d) => d.function.name)).toEqual(["svc__v1"]);

    server.update({ tools: [{ name: "v2" }] });
    await second.refresh();
    expect(second.definitions.map((d) => d.function.name)).toEqual(["svc__v2"]);
    expect(countMethod(server, "tools/list")).toBe(2);

    // Quitting Redis routes cache-store failures to client.onerror and falls through to the wire.
    await secondEnv.redis?.quit();
    server.update({ tools: [{ name: "v3" }] });
    await second.refresh();
    expect(second.definitions.map((d) => d.function.name)).toEqual(["svc__v3"]);
    expect(secondEnv.logger.spies.warn).toHaveBeenCalled();
    await second.close();
  });
});
