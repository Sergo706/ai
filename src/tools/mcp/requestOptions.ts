import type {
  CacheableRequestOptions,
  RequestOptions,
} from "@modelcontextprotocol/client";
import type { McpCacheMode } from "./types/cache";
import type { McpServerConfig } from "./types/config";
import type { McpRequestOptionsInput } from "./types/internal";

/**
 * Builds MCP SDK `RequestOptions` for one RPC from server config and per-call inputs.
 *
 * Progress handling (`onprogress`, `resetTimeoutOnProgress`, `maxTotalTimeout`)
 * is attached only when `input.progressContext` is provided (`tools/call`,
 * `resources/read`, and `prompts/get`).
 */
export function requestOptionsFor(
  config: McpServerConfig,
  input?: McpRequestOptionsInput,
): RequestOptions | undefined {
  const progressContext = input?.progressContext;
  const wantsProgress =
    progressContext !== undefined &&
    (config.onProgress !== undefined || config.resetTimeoutOnProgress === true);

  const timeout = config.requestTimeoutMs;
  const signal = input?.signal;
  const resetTimeoutOnProgress =
    wantsProgress && config.resetTimeoutOnProgress === true ? true : undefined;
  const maxTotalTimeout =
    wantsProgress && config.maxTotalTimeoutMs !== undefined
      ? config.maxTotalTimeoutMs
      : undefined;

  if (timeout === undefined && signal === undefined && !wantsProgress) {
    return undefined;
  }

  let onprogress: RequestOptions["onprogress"];
  if (wantsProgress) {
    const handler = config.onProgress;
    const log = input?.log;
    onprogress = (progress) => {
      if (handler === undefined) return;
      try {
        handler(progress, progressContext);
      } catch (err: unknown) {
        log?.warn(
          {
            err,
            namespace: config.namespace,
            operation: progressContext.operation,
            target: progressContext.target,
          },
          "[mcp] onProgress callback threw an error",
        );
      }
    };
  }

  return {
    ...(timeout === undefined ? {} : { timeout }),
    ...(signal === undefined ? {} : { signal }),
    ...(onprogress === undefined ? {} : { onprogress }),
    ...(resetTimeoutOnProgress === undefined ? {} : { resetTimeoutOnProgress }),
    ...(maxTotalTimeout === undefined ? {} : { maxTotalTimeout }),
  };
}

/**
 * Builds MCP SDK `CacheableRequestOptions` by attaching an optional SEP-2549
 * `cacheMode` onto {@link requestOptionsFor}.
 */
export function cacheableRequestOptionsFor(
  config: McpServerConfig,
  cacheMode: McpCacheMode | undefined,
  input?: McpRequestOptionsInput,
): CacheableRequestOptions | undefined {
  const base = requestOptionsFor(config, input);
  if (cacheMode === undefined) return base;
  return base === undefined ? { cacheMode } : { ...base, cacheMode };
}
