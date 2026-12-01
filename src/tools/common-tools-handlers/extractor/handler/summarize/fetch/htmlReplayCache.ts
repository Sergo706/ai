import type { CachedHtmlResponse } from "./types";

const MAX_CACHED_HTML_BYTES = 10 * 1024 * 1024;

export function isHtmlResponse(response: Response): boolean {
  const ct = response.headers.get("content-type")?.toLowerCase() ?? "";
  return ct.includes("text/html") || ct.includes("application/xhtml+xml");
}

export function replayCachedHtml(cached: CachedHtmlResponse): Response {
  const replay = new Response(cached.body, {
    status: cached.status,
    statusText: cached.statusText,
    headers: cached.headers,
  });
  if (cached.finalUrl) {
    Object.defineProperty(replay, "url", { value: cached.finalUrl });
  }
  return replay;
}

export function tapHtmlResponseForCache(
  requestUrl: string,
  response: Response,
  htmlCache: Map<string, CachedHtmlResponse>,
): Response {
  if (!response.ok || !response.body || !isHtmlResponse(response)) {
    return response;
  }

  const declaredLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_CACHED_HTML_BYTES) {
    return response;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let overflowed = false;

  const tappedStream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        if (!overflowed) {
          const merged = new Uint8Array(totalBytes);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          const replayHeaders: [string, string][] = [];
          response.headers.forEach((headerValue, headerKey) => {
            const lower = headerKey.toLowerCase();
            if (lower !== "content-encoding" && lower !== "content-length") {
              replayHeaders.push([headerKey, headerValue]);
            }
          });
          replayHeaders.push(["content-length", String(merged.byteLength)]);
          htmlCache.set(requestUrl, {
            finalUrl: response.url || requestUrl,
            status: response.status,
            statusText: response.statusText,
            headers: replayHeaders,
            body: merged,
          });
        }
        controller.close();
        return;
      }

      if (!overflowed) {
        if (totalBytes + value.byteLength > MAX_CACHED_HTML_BYTES) {
          overflowed = true;
          chunks.length = 0;
        } else {
          chunks.push(value);
          totalBytes += value.byteLength;
        }
      }
      controller.enqueue(value);
    },
    cancel(reason) {
      chunks.length = 0;
      return reader.cancel(reason);
    },
  });

  const wrapped = new Response(tappedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  if (response.url) {
    Object.defineProperty(wrapped, "url", { value: response.url });
  }
  return wrapped;
}
