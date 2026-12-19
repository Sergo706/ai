import { Buffer } from "node:buffer";
import type {
  CacheEntry,
  CacheKey,
  ResponseCacheStore,
} from "@modelcontextprotocol/client";
import { MiniCache } from "@riavzon/utils";
import type Redis from "ioredis";
import { getStorage } from "../../config/config";
import { mcpServerKey, sha256Hex } from "./serverKey";
import type { McpServerConfig } from "./types/config";
import type { McpClientPeer, StoredMcpCacheEntry } from "./types/internal";

const CACHE_KEY_PREFIX = "ai:mcp:cache";
const MAX_TTL_SECONDS = 86_400;
const UNEXPIRING_TTL_SECONDS = 300;
const SCAN_COUNT = 100;

const memoryStores = new WeakMap<MiniCache, Map<string, ResponseCacheStore>>();

function encodeMethod(method: string): string {
  return Buffer.from(method, "utf8").toString("base64url");
}

function entryKey(prefix: string, key: CacheKey): string {
  const digest = sha256Hex(
    JSON.stringify([key.partition ?? "", key.params ?? ""]),
  );
  return `${prefix}:entry:${encodeMethod(key.method)}:${digest}`;
}

function ttlSecondsFor(expiresAt: number | undefined): number {
  if (expiresAt === undefined) return UNEXPIRING_TTL_SECONDS;
  const remainingMs = expiresAt - Date.now();
  return Math.min(MAX_TTL_SECONDS, Math.max(1, Math.ceil(remainingMs / 1000)));
}

function parseStoredEntry(raw: string): CacheEntry | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Partial<StoredMcpCacheEntry>;
  if (typeof record.value !== "string" || typeof record.stamp !== "number") {
    return undefined;
  }
  return {
    value: record.value,
    stamp: record.stamp,
    ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
    ...(record.scope === undefined ? {} : { scope: record.scope }),
  };
}

async function deleteByPattern(redis: Redis, pattern: string): Promise<void> {
  let cursor = "0";
  do {
    const [nextCursor, keys] = await redis.scan(
      cursor,
      "MATCH",
      pattern,
      "COUNT",
      SCAN_COUNT,
    );
    cursor = nextCursor;
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  } while (cursor !== "0");
}

function createRedisResponseCacheStore(
  redis: Redis,
  serverKey: string,
): ResponseCacheStore {
  const prefix = `${CACHE_KEY_PREFIX}:${serverKey}`;
  const stampKey = `${prefix}:stamp`;

  return {
    async get(key) {
      const redisKey = entryKey(prefix, key);
      const raw = await redis.get(redisKey);
      if (raw === null) return undefined;
      const entry = parseStoredEntry(raw);
      if (entry === undefined) {
        await redis.del(redisKey);
        return undefined;
      }
      return entry;
    },

    async set(key, entry) {
      const stamp = await redis.incr(stampKey);
      const payload: StoredMcpCacheEntry = {
        value: entry.value,
        stamp,
        ...(entry.expiresAt === undefined
          ? {}
          : { expiresAt: entry.expiresAt }),
        ...(entry.scope === undefined ? {} : { scope: entry.scope }),
      };
      await redis.setex(
        entryKey(prefix, key),
        ttlSecondsFor(entry.expiresAt),
        JSON.stringify(payload),
      );
      return stamp;
    },

    async delete(key) {
      await redis.del(entryKey(prefix, key));
    },

    async evict(method) {
      await deleteByPattern(redis, `${prefix}:entry:${encodeMethod(method)}:*`);
    },

    async clear() {
      // Keep the stamp key so write stamps stay strictly monotonic across live clients.
      await deleteByPattern(redis, `${prefix}:entry:*`);
    },
  };
}

/**
 * Resolves the MCP SDK `ResponseCacheStore` for one server config.
 *
 * Returns `undefined` unless `config.cache?.useStorage` is `true`, leaving the
 * SDK to allocate a fresh per-client in-memory store.
 */
export function resolveResponseCacheStore(
  config: McpServerConfig,
  clientPeer: McpClientPeer,
): ResponseCacheStore | undefined {
  if (config.cache?.useStorage !== true) return undefined;

  const storage = getStorage();
  const serverKey = mcpServerKey(config);

  if (storage instanceof MiniCache) {
    let byServer = memoryStores.get(storage);
    if (byServer === undefined) {
      byServer = new Map<string, ResponseCacheStore>();
      memoryStores.set(storage, byServer);
    }
    let store = byServer.get(serverKey);
    if (store === undefined) {
      store = new clientPeer.InMemoryResponseCacheStore();
      byServer.set(serverKey, store);
    }
    return store;
  }

  return createRedisResponseCacheStore(storage, serverKey);
}
