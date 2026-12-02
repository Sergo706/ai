import type { Logger } from "../../src/config/configSchema";
import type { RunHandle } from "../../src/runs/types";
import { loadConfig, type LoadedConfig } from "./config";
import { libLogger, resetLibLogger } from "./logger";

/** An ISO-8601 timestamp `ms` in the past (defaults to 60s for stale leases). */
export function longAgo(ms = 60_000): string {
  return new Date(Date.now() - ms).toISOString();
}

/** Construct an in-memory `RunHandle` with sane defaults for registry/stream tests. */
export function makeRunHandle(partial: Partial<RunHandle> = {}): RunHandle {
  return {
    id: "run-1",
    kind: "workflow",
    startedAt: Date.now(),
    status: "running",
    events: [],
    eventIds: [],
    controller: new AbortController(),
    subscribers: new Set(),
    ...partial,
  };
}

export type EventStoreModule = typeof import("../../src/runs/eventStore/index");
export type EventStoreSharedModule =
  typeof import("../../src/runs/eventStore/shared");

export interface MemoryEventStoreHarness {
  store: EventStoreModule;
  shared: EventStoreSharedModule;
  cleanup: () => Promise<void>;
}

export interface RedisEventStoreHarness extends MemoryEventStoreHarness {
  redis: NonNullable<LoadedConfig["redis"]>;
}

export type EventStoreHarness = RedisEventStoreHarness;

/**
 * Boot an isolated `eventStore` harness backed by real Redis.
 *
 * Uses `loadConfig()` (which resets the Vitest module registry) so the event
 * store reads the freshly configured `ioredis` client instead of `MiniCache`.
 */
export async function bootRedisEventStore(
  runId: string,
  redisUrl: string,
  logger: Logger = libLogger,
): Promise<RedisEventStoreHarness> {
  resetLibLogger();
  const env = await loadConfig({ redisUrl, logger });
  if (!env.redis) throw new Error("Expected real Redis client");
  const store = await import("../../src/runs/eventStore/index");
  const shared = await import("../../src/runs/eventStore/shared");
  await env.redis.del(shared.streamKey(runId));
  return {
    store,
    shared,
    redis: env.redis,
    cleanup: async () => {
      await env.redis?.del(shared.streamKey(runId));
      await env.cleanup();
    },
  };
}

/**
 * Boot an isolated `eventStore` harness backed by the in-memory fallback
 * (`MiniCache`), cleaning the stream key on teardown.
 */
export async function bootMemoryEventStore(
  runId: string,
  logger: Logger = libLogger,
): Promise<MemoryEventStoreHarness> {
  resetLibLogger();
  const env = await loadConfig({ logger });
  const store = await import("../../src/runs/eventStore/index");
  const shared = await import("../../src/runs/eventStore/shared");
  await store.dropStream(runId);
  return {
    store,
    shared,
    cleanup: async () => {
      await store.dropStream(runId);
      await env.cleanup();
    },
  };
}
