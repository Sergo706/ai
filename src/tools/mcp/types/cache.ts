import type {
  CacheMode,
  DiscoverResult,
  Implementation,
  ProtocolEra,
} from "@modelcontextprotocol/client";

/**
 * Per-call cache disposition for SEP-2549 cacheable MCP operations
 * (`tools/list`, `resources/list`, `resources/templates/list`, `prompts/list`,
 * and `resources/read`).
 *
 * - `"use"`: serve a still-fresh cached entry; fetch and store on miss/stale.
 * - `"refresh"`: always fetch from the server and overwrite the cached entry.
 * - `"bypass"`: always fetch without reading or writing the cache.
 */
export type McpCacheMode = CacheMode;

/** TTL settings for cached `server/discover` vs. legacy era verdicts. */
export interface McpPriorDiscoveryOptions {
  /**
   * Optional upper bound in milliseconds when caching a `"modern"`
   * `server/discover` verdict.
   *
   * When omitted, the server's `discover.ttlMs` is honored (clamped to the SDK
   * 24-hour maximum). A server-returned `ttlMs` of `0` is never cached.
   */
  modernTtlMs?: number;
  /**
   * Lifetime in milliseconds for a cached `"legacy"` verdict.
   *
   * Kept bounded so servers upgraded to `2026-07-28` are re-probed after this
   * window. Set to `0` to skip caching legacy verdicts.
   *
   * @default 300_000 (5 minutes)
   */
  legacyTtlMs?: number;
}

/** Opt-in response caching and prior-discovery settings for one MCP server. */
export interface McpCacheOptions {
  /**
   * Share SEP-2549 cached responses through the storage configured by
   * `configuration()` (`getStorage()`).
   *
   * When configured with Redis, entries are persisted under an endpoint-scoped
   * key prefix with monotonic stamps and bounded TTLs. When configured with
   * `"memory"`, an SDK `InMemoryResponseCacheStore` is shared per configured
   * `MiniCache` instance and endpoint.
   *
   * Always set `partition` when multiple users with separate credentials share
   * the same Redis instance.
   *
   * @default false
   */
  useStorage?: boolean;
  /**
   * Per-principal identifier (for example, an auth subject or tenant ID) used
   * to isolate `cacheScope: "private"` responses and cached `priorDiscovery`
   * verdicts across authorization contexts.
   *
   * `cacheScope: "public"` responses remain shared across callers connected to
   * the same server endpoint.
   */
  partition?: string;
  /**
   * Fallback TTL in milliseconds when a cacheable response omits `ttlMs`.
   *
   * Explicit server-sent `ttlMs` values (including `0`) always win.
   *
   * @default 0
   */
  defaultTtlMs?: number;
  /**
   * Cache the negotiated protocol era (`"modern"` `DiscoverResult` or
   * `"legacy"`) in `getStorage()` and pass it to `connect({ prior })` on later
   * connects to skip the `server/discover` probe round trip.
   *
   * Ignored when `versionNegotiation.mode` is `"legacy"`. Pass `true` for
   * defaults or an object to customize TTLs. If a cached `"modern"` verdict
   * fails on connect or on the first catalog read, the client clears the entry
   * and retries once without `prior`.
   *
   * @default false
   */
  priorDiscovery?: boolean | McpPriorDiscoveryOptions;
}

/** Negotiated protocol metadata for one connected MCP server. */
export interface McpServerInfo {
  /** Namespace of the server, if configured. */
  namespace?: string;
  /** Negotiated protocol era (`"modern"` for `2026-07-28+`, `"legacy"` for `2025-*`). */
  era?: ProtocolEra;
  /** Negotiated protocol revision (for example, `"2026-07-28"` or `"2025-06-18"`). */
  protocolVersion?: string;
  /** Self-reported server identity, when supplied by the server. */
  serverInfo?: Implementation;
  /** `server/discover` payload on modern connections; omitted on legacy connections. */
  discover?: DiscoverResult;
}
