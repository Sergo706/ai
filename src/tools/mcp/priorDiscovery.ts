import type {
  Client,
  PriorDiscovery,
  VersionNegotiationMode,
} from "@modelcontextprotocol/client";
import { cacheDel, cacheGet, cacheSet } from "../../config/config";
import type { Logger } from "../../config/configSchema";
import { versionNegotiationFor } from "./peers";
import { mcpServerKey, sha256Hex } from "./serverKey";
import type { McpServerConfig } from "./types/config";
import type { ResolvedPriorDiscoveryOptions } from "./types/internal";

const PRIOR_KEY_PREFIX = "ai:mcp:prior";
const DEFAULT_LEGACY_TTL_MS = 300_000;
const MAX_PRIOR_TTL_MS = 86_400_000;

function priorKeyFor(config: McpServerConfig): string {
  const digest = sha256Hex(
    JSON.stringify([mcpServerKey(config), config.cache?.partition ?? ""]),
  );
  return `${PRIOR_KEY_PREFIX}:${digest}`;
}

function parsePrior(raw: string): PriorDiscovery | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const candidate = parsed as Record<string, unknown>;
  if (candidate.kind === "legacy" && !("discover" in candidate)) {
    return { kind: "legacy" };
  }
  if (candidate.kind === "modern") {
    const discover = candidate.discover;
    if (
      typeof discover === "object" &&
      discover !== null &&
      Array.isArray((discover as Record<string, unknown>).supportedVersions)
    ) {
      return candidate as unknown as PriorDiscovery;
    }
  }
  return undefined;
}

function matchesNegotiationMode(
  prior: PriorDiscovery,
  mode: VersionNegotiationMode,
): boolean {
  if (typeof mode === "object") {
    return (
      prior.kind === "modern" &&
      prior.discover.supportedVersions.includes(mode.pin)
    );
  }
  return true;
}

/**
 * Resolves normalized `priorDiscovery` TTL options for `config`, or `undefined`
 * when disabled or when `versionNegotiation.mode` is `"legacy"`.
 */
export function resolvePriorDiscoveryOptions(
  config: McpServerConfig,
): ResolvedPriorDiscoveryOptions | undefined {
  const setting = config.cache?.priorDiscovery;
  if (!setting) return undefined;

  const mode = versionNegotiationFor(config).mode ?? "legacy";
  if (mode === "legacy") return undefined;

  if (setting === true) {
    return { legacyTtlMs: DEFAULT_LEGACY_TTL_MS };
  }
  return {
    ...(setting.modernTtlMs === undefined
      ? {}
      : { modernTtlMs: setting.modernTtlMs }),
    legacyTtlMs: setting.legacyTtlMs ?? DEFAULT_LEGACY_TTL_MS,
  };
}

/** Removes any cached `prior` discovery verdict for `config` and its partition. */
export async function clearPriorDiscovery(
  config: McpServerConfig,
): Promise<void> {
  await cacheDel(priorKeyFor(config));
}

/**
 * Reads a cached `PriorDiscovery` verdict from `getStorage()`.
 *
 * Deletes and discards corrupt entries, and skips verdicts incompatible with a
 * pinned `versionNegotiation.mode`.
 */
export async function readPriorDiscovery(
  config: McpServerConfig,
  log: Logger,
): Promise<PriorDiscovery | undefined> {
  const raw = await cacheGet<string>(priorKeyFor(config));
  if (raw === null) return undefined;

  const parsed = parsePrior(raw);
  if (parsed === undefined) {
    await clearPriorDiscovery(config);
    log.warn(
      { namespace: config.namespace },
      "[mcp] Cleared invalid cached prior discovery entry",
    );
    return undefined;
  }

  const mode = versionNegotiationFor(config).mode ?? "legacy";
  return matchesNegotiationMode(parsed, mode) ? parsed : undefined;
}

/**
 * Persists a freshly negotiated protocol era verdict with a bounded TTL.
 *
 * Call only after a fresh connect (never after adopting a cached `prior`) so
 * legacy verdicts age out on schedule and upgraded servers are re-probed.
 */
export async function writePriorDiscovery(
  config: McpServerConfig,
  client: Client,
  options: ResolvedPriorDiscoveryOptions,
): Promise<void> {
  const era = client.getProtocolEra();
  const key = priorKeyFor(config);

  if (era === "legacy") {
    if (options.legacyTtlMs <= 0) {
      await cacheDel(key);
      return;
    }
    const payload: PriorDiscovery = { kind: "legacy" };
    await cacheSet(key, JSON.stringify(payload), options.legacyTtlMs);
    return;
  }

  if (era !== "modern") return;
  const discover = client.getDiscoverResult();
  if (discover === undefined) return;

  const rawTtl = typeof discover.ttlMs === "number" ? discover.ttlMs : 0;
  const serverTtl = Math.min(rawTtl, MAX_PRIOR_TTL_MS);
  const ttlMs =
    options.modernTtlMs === undefined
      ? serverTtl
      : Math.min(serverTtl, options.modernTtlMs);
  if (ttlMs <= 0) {
    await cacheDel(key);
    return;
  }

  const payload: PriorDiscovery = { kind: "modern", discover };
  await cacheSet(key, JSON.stringify(payload), ttlMs);
}
