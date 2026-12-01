import { AsyncLocalStorage } from "node:async_hooks";
import { throwIfAborted } from "../../../../../execution/errors";
import type { ExtractionFetchContext } from "./types";
import { replayCachedHtml, tapHtmlResponseForCache } from "./htmlReplayCache";

const fetchContextStorage = new AsyncLocalStorage<ExtractionFetchContext>();

export function runWithExtractionFetchContext<T>(
  ctx: ExtractionFetchContext,
  fn: () => Promise<T>,
): Promise<T> {
  return fetchContextStorage.run(ctx, fn);
}

function normalizeRequestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isGetRequest(
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
): boolean {
  const method =
    init?.method ?? (input instanceof Request ? input.method : "GET");
  return method.toUpperCase() === "GET";
}

export function createExtractionFetch(baseFetch?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const impl = baseFetch ?? globalThis.fetch;
    const ctx = fetchContextStorage.getStore();
    if (!ctx) return impl(input, init);

    throwIfAborted(ctx.signal);

    const requestUrl = normalizeRequestUrl(input);
    if (
      ctx.blockedTrackUrl !== undefined &&
      requestUrl === ctx.blockedTrackUrl
    ) {
      return new Response(null, { status: 404, statusText: "Track skipped" });
    }

    const canCacheHtml =
      ctx.htmlCache !== undefined && isGetRequest(input, init);
    if (canCacheHtml) {
      const cached = ctx.htmlCache?.get(requestUrl);
      if (cached) {
        return replayCachedHtml(cached);
      }
    }

    let nextInit = init;
    if (ctx.signal) {
      const requestSignal =
        init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const signal = requestSignal
        ? AbortSignal.any([requestSignal, ctx.signal])
        : ctx.signal;
      nextInit = { ...init, signal };
    }

    let response: Response;
    try {
      response = await impl(input, nextInit);
    } catch (err: unknown) {
      throwIfAborted(ctx.signal);
      throw err;
    }

    if (canCacheHtml && ctx.htmlCache) {
      return tapHtmlResponseForCache(requestUrl, response, ctx.htmlCache);
    }
    return response;
  };
}
