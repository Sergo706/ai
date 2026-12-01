import { describe, expect, it, vi } from "vitest";
import { RequestAbortedError } from "../../../../../execution/errors.js";
import {
  type CachedHtmlResponse,
  createExtractionFetch,
  isHtmlResponse,
  runWithExtractionFetchContext,
} from "../fetch/index.js";

describe("createExtractionFetch", () => {
  it("passes through unchanged when called outside an extraction context", async () => {
    const baseFetch = vi.fn<typeof fetch>(
      async () => new Response("direct", { status: 200 }),
    );
    const wrapped = createExtractionFetch(baseFetch);

    const res = await wrapped("https://example.com/plain");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("direct");
    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it("forwards caller signal and combines it with init.signal", async () => {
    const seenSignals: (AbortSignal | null | undefined)[] = [];
    const baseFetch = vi.fn<typeof fetch>(async (_input, init) => {
      seenSignals.push(init?.signal);
      return new Response("ok", { status: 200 });
    });
    const wrapped = createExtractionFetch(baseFetch);

    const caller = new AbortController();
    const inner = new AbortController();

    await runWithExtractionFetchContext({ signal: caller.signal }, async () => {
      await wrapped("https://example.com/a");
      await wrapped("https://example.com/b", { signal: inner.signal });
    });

    expect(seenSignals[0]).toBe(caller.signal);
    expect(seenSignals[1]).not.toBe(caller.signal);
    expect(seenSignals[1]).not.toBe(inner.signal);
    expect(seenSignals[1]?.aborted).toBe(false);

    caller.abort();
    expect(seenSignals[1]?.aborted).toBe(true);
  });

  it("throws RequestAbortedError immediately when caller signal is pre-aborted", async () => {
    const baseFetch = vi.fn<typeof fetch>();
    const wrapped = createExtractionFetch(baseFetch);
    const caller = new AbortController();
    caller.abort();

    await expect(
      runWithExtractionFetchContext({ signal: caller.signal }, () =>
        wrapped("https://example.com/a"),
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(baseFetch).not.toHaveBeenCalled();
  });

  it("maps mid-flight fetch errors to RequestAbortedError when caller signal aborts", async () => {
    const caller = new AbortController();
    const baseFetch = vi.fn<typeof fetch>(async (_input, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    });
    const wrapped = createExtractionFetch(baseFetch);

    const pending = runWithExtractionFetchContext(
      { signal: caller.signal },
      () => wrapped("https://example.com/slow"),
    );
    caller.abort();

    await expect(pending).rejects.toBeInstanceOf(RequestAbortedError);
  });

  it("replays a cached HTML GET response on Pass 2 without issuing a second fetch", async () => {
    const html = "<html><body><h1>Article</h1><p>Body text</p></body></html>";
    const baseFetch = vi.fn<typeof fetch>(async () => {
      const res = new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-encoding": "gzip",
        },
      });
      Object.defineProperty(res, "url", {
        value: "https://example.com/canonical",
      });
      return res;
    });
    const wrapped = createExtractionFetch(baseFetch);
    const htmlCache = new Map<string, CachedHtmlResponse>();

    await runWithExtractionFetchContext({ htmlCache }, async () => {
      const first = await wrapped("https://example.com/short");
      expect(first.url).toBe("https://example.com/canonical");
      expect(await first.text()).toBe(html);
    });

    await runWithExtractionFetchContext(
      { htmlCache, blockedTrackUrl: "https://example.com/track.vtt" },
      async () => {
        const second = await wrapped("https://example.com/short");
        expect(second.url).toBe("https://example.com/canonical");
        expect(second.headers.get("content-encoding")).toBeNull();
        expect(second.headers.get("content-length")).toBe(
          String(Buffer.byteLength(html)),
        );
        expect(await second.text()).toBe(html);
      },
    );

    expect(baseFetch).toHaveBeenCalledTimes(1);
  });

  it("does not cache non-HTML, non-GET, or non-OK responses", async () => {
    const baseFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.endsWith("/json")) {
        return new Response('{"ok":true}', {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/err")) {
        return new Response("<html>error</html>", {
          status: 500,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(`<html>${init?.method ?? "GET"}</html>`, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });
    const wrapped = createExtractionFetch(baseFetch);
    const htmlCache = new Map<string, CachedHtmlResponse>();

    await runWithExtractionFetchContext({ htmlCache }, async () => {
      await (await wrapped("https://example.com/json")).text();
      await (await wrapped("https://example.com/err")).text();
      await (
        await wrapped("https://example.com/post", { method: "POST" })
      ).text();
    });

    expect(htmlCache.size).toBe(0);
    expect(baseFetch).toHaveBeenCalledTimes(3);
  });

  it("skips caching HTML responses whose declared Content-Length exceeds 10 MiB", async () => {
    const baseFetch = vi.fn<typeof fetch>(
      async () =>
        new Response("<html>big</html>", {
          status: 200,
          headers: {
            "content-type": "text/html",
            "content-length": String(11 * 1024 * 1024),
          },
        }),
    );
    const wrapped = createExtractionFetch(baseFetch);
    const htmlCache = new Map<string, CachedHtmlResponse>();

    await runWithExtractionFetchContext({ htmlCache }, async () => {
      const res = await wrapped("https://example.com/huge");
      expect(await res.text()).toBe("<html>big</html>");
    });

    expect(htmlCache.size).toBe(0);
  });

  it("returns 404 for blockedTrackUrl across string, URL, and Request inputs", async () => {
    const baseFetch = vi.fn<typeof fetch>(
      async () => new Response("allowed", { status: 200 }),
    );
    const wrapped = createExtractionFetch(baseFetch);
    const blocked = "https://example.com/media/captions.vtt";

    await runWithExtractionFetchContext(
      { blockedTrackUrl: blocked },
      async () => {
        const r1 = await wrapped(blocked);
        const r2 = await wrapped(new URL(blocked));
        const r3 = await wrapped(new Request(blocked));
        const r4 = await wrapped("https://example.com/article");

        expect(r1.status).toBe(404);
        expect(r2.status).toBe(404);
        expect(r3.status).toBe(404);
        expect(r4.status).toBe(200);
        expect(await r4.text()).toBe("allowed");
      },
    );

    expect(baseFetch).toHaveBeenCalledTimes(1);
  });
});

describe("isHtmlResponse", () => {
  it("recognizes text/html and application/xhtml+xml case-insensitively", () => {
    expect(
      isHtmlResponse(
        new Response("", {
          headers: { "content-type": "TEXT/HTML; charset=utf-8" },
        }),
      ),
    ).toBe(true);
    expect(
      isHtmlResponse(
        new Response("", {
          headers: { "content-type": "application/xhtml+xml" },
        }),
      ),
    ).toBe(true);
    expect(
      isHtmlResponse(
        new Response("", { headers: { "content-type": "text/markdown" } }),
      ),
    ).toBe(false);
  });
});
