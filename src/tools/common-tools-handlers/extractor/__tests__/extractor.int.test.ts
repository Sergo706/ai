import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type LoadedConfig } from "~~/test/test-utils/config";

interface LocalMediaBinaries {
  ytDlpBin: string;
  whisperCppBin: string;
  whisperCppModelPath: string;
  sampleMp3: string;
  sampleWav: string;
}

function hasExecutable(bin: string): boolean {
  try {
    execFileSync(bin, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Local binary media transcription tests require yt-dlp, ffmpeg, whisper.cpp,
 * a GGML model, and sample audio. Skip in CI or whenever any local binary/asset
 * is absent so the integration suite stays portable and deterministic.
 */
function detectLocalMediaBinaries(): LocalMediaBinaries | null {
  if (process.env.CI === "true" || process.env.CI === "1") return null;

  const ytDlpBin = process.env.TEST_YT_DLP_BIN ?? "/usr/local/bin/yt-dlp";
  const whisperCppBin =
    process.env.TEST_WHISPER_CPP_BIN ??
    "/home/sergio/test/whisper.cpp/build/bin/whisper-cli";
  const whisperCppModelPath =
    process.env.TEST_WHISPER_CPP_MODEL ??
    "/home/sergio/test/whisper.cpp/models/ggml-small.bin";
  const sampleMp3 =
    process.env.TEST_AUDIO_SAMPLE_MP3 ??
    "/home/sergio/test/whisper.cpp/samples/jfk.mp3";
  const sampleWav =
    process.env.TEST_AUDIO_SAMPLE_WAV ??
    "/home/sergio/test/whisper.cpp/samples/jfk.wav";

  const requiredPaths = [
    ytDlpBin,
    whisperCppBin,
    whisperCppModelPath,
    sampleMp3,
    sampleWav,
  ];
  if (!requiredPaths.every((p) => fs.existsSync(p))) return null;
  if (!hasExecutable("ffmpeg")) return null;

  return {
    ytDlpBin,
    whisperCppBin,
    whisperCppModelPath,
    sampleMp3,
    sampleWav,
  };
}

const localMedia = detectLocalMediaBinaries();

const HTML_BODY = `<!doctype html>
<html lang="en">
<head><title>Integration Article</title></head>
<body>
  <article>
    <h1>Integration Article</h1>
    <p>This integration article verifies real HTML extraction through summarize-core with enough prose to pass the default character floor cleanly.</p>
  </article>
</body>
</html>`;

const FRONTMATTER_MD = `---
title: "Agents Runtime"
description: "Guide to createAgent"
---

# Ignored Duplicate Heading

Use \`createAgent<Context>()\` and direct links like <https://ai.riavzon.com/agents> without HTML stripping.
`;

const H1_MD = `# Riavzon Sitemap

- [Agents](https://ai.riavzon.com/agents) — Runtime guide for \`Agent<T>\` pipelines.
- [Workflows](https://ai.riavzon.com/workflows) — Durable checkpointed runs.
`;

const ROBOTS_TXT = `# START nuxt-robots (indexable)
User-agent: *
Allow: /
Sitemap: https://ai.riavzon.com/sitemap.xml
# Keep enough characters here to comfortably clear the default 80-character minimum threshold.
`;

const SITEMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://ai.riavzon.com/</loc></url>
  <url><loc>https://ai.riavzon.com/agents</loc></url>
  <url><loc>https://ai.riavzon.com/workflows</loc></url>
</urlset>`;

const OPENAPI_JSON = JSON.stringify(
  {
    openapi: "3.1.0",
    info: {
      title: "Riavzon AI",
      description:
        "Machine-readable API specification for Riavzon AI documentation endpoints.",
    },
    paths: { "/llms.txt": { get: { summary: "Fetch llms.txt index" } } },
  },
  null,
  2,
);

const API_CATALOG_JSON = JSON.stringify({
  linkset: [
    {
      anchor: "https://ai.riavzon.com/mcp",
      "service-desc": [
        {
          href: "https://ai.riavzon.com/openapi.json",
          type: "application/openapi+json",
        },
      ],
    },
  ],
});

const PDF_BYTES = Buffer.from(
  "%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<<>>\nendobj\n",
);
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

const ANTHEM_VTT = `WEBVTT

00:00:00.000 --> 00:00:05.000
Hail to the Chief we have chosen for the nation,

00:00:05.000 --> 00:00:10.000
Hail to the Chief! We salute him, one and all.
`;

const KEYNOTE_VTT = `WEBVTT

00:00:00.000 --> 00:00:05.000
Welcome to the distributed systems keynote covering consensus protocols,

00:00:05.000 --> 00:00:10.000
fencing tokens, and crash recovery across replicated services.
`;

const HTML_ARTICLE_WITH_AUDIO_TRACK = `<!doctype html>
<html>
<head><title>President of the United States</title></head>
<body>
<article>
<h1>President of the United States</h1>
<p>The president of the United States is the head of state and head of government of the United States. The president directs the executive branch of the federal government and is the commander-in-chief of the United States Armed Forces.</p>
<p>Article II of the Constitution establishes the executive branch of the federal government and vests executive power in the president, who is elected indirectly through the Electoral College to a four-year term.</p>
<audio controls src="/anthem.ogg">
  <track kind="captions" srclang="en" label="English" src="/anthem.vtt" default>
</audio>
</article>
</body>
</html>`;

const HTML_VIDEO_ONLY_WITH_TRACK = `<!doctype html>
<html>
<head><title>Keynote Video</title></head>
<body>
<main>
  <video controls src="/keynote.mp4">
    <track kind="captions" srclang="en" label="English" src="/keynote.vtt" default>
  </video>
</main>
</body>
</html>`;

const isCi = process.env.CI === "true" || process.env.CI === "1";

describe("extractor", () => {
  let server: http.Server;
  let baseUrl = "";
  let env: LoadedConfig | undefined;
  let articleWithAudioTrackHits = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      switch (req.url) {
        case "/article":
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(HTML_BODY);
          return;
        case "/raw/agents.md":
          res.writeHead(200, {
            "Content-Type": "text/markdown; charset=utf-8",
          });
          res.end(FRONTMATTER_MD);
          return;
        case "/sitemap.md":
          res.writeHead(200, {
            "Content-Type": "text/markdown; charset=utf-8",
          });
          res.end(H1_MD);
          return;
        case "/robots.txt":
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(ROBOTS_TXT);
          return;
        case "/sitemap.xml":
          res.writeHead(200, { "Content-Type": "text/xml; charset=UTF-8" });
          res.end(SITEMAP_XML);
          return;
        case "/openapi.json":
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(OPENAPI_JSON);
          return;
        case "/.well-known/api-catalog":
          res.writeHead(200, {
            "Content-Type": "application/linkset+json; charset=utf-8",
          });
          res.end(API_CATALOG_JSON);
          return;
        case "/large.txt":
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("word ".repeat(2000));
          return;
        case "/doc.pdf":
          res.writeHead(200, { "Content-Type": "application/pdf" });
          res.end(PDF_BYTES);
          return;
        case "/logo.png":
          res.writeHead(200, { "Content-Type": "image/png" });
          res.end(PNG_BYTES);
          return;
        case "/spoofed-pdf.txt":
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(PDF_BYTES);
          return;
        case "/download.txt":
          res.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Disposition": 'attachment; filename="download.txt"',
          });
          res.end("a".repeat(200));
          return;
        case "/article-with-audio-track":
          articleWithAudioTrackHits += 1;
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(HTML_ARTICLE_WITH_AUDIO_TRACK);
          return;
        case "/anthem.vtt":
          res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8" });
          res.end(ANTHEM_VTT);
          return;
        case "/video-only-with-track":
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(HTML_VIDEO_ONLY_WITH_TRACK);
          return;
        case "/keynote.vtt":
          res.writeHead(200, { "Content-Type": "text/vtt; charset=utf-8" });
          res.end(KEYNOTE_VTT);
          return;
        case "/slow": {
          const timer = setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
              });
              res.end(HTML_BODY);
            }
          }, 10_000);
          req.on("close", () => {
            clearTimeout(timer);
          });
          return;
        }
        default:
          res.writeHead(404, { "Content-Type": "text/plain" });
          res.end("not found");
      }
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address for test server");
    }
    baseUrl = `http://127.0.0.1:${String(address.port)}`;
  });

  afterEach(async () => {
    await env?.cleanup();
    env = undefined;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  });

  it("extracts HTML, Markdown, plain text, XML, JSON, and linkset+json unmangled", async () => {
    env = await loadConfig({ dialect: "sqlite" });
    const { extractManyWithSummarize } =
      await import("../handler/summarize/extractManyWithSummarize.js");

    const urls = [
      `${baseUrl}/article`,
      `${baseUrl}/raw/agents.md`,
      `${baseUrl}/sitemap.md`,
      `${baseUrl}/robots.txt`,
      `${baseUrl}/sitemap.xml`,
      `${baseUrl}/openapi.json`,
      `${baseUrl}/.well-known/api-catalog`,
    ];

    const outcomes = await extractManyWithSummarize(urls);
    expect(outcomes.map((o) => o.ok)).toStrictEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);

    const byPath = new Map(
      outcomes.map((o) => {
        if (!o.ok) throw o.error;
        return [new URL(o.url).pathname, o.value];
      }),
    );

    expect(byPath.get("/article")?.title).toBe("Integration Article");
    expect(byPath.get("/article")?.content).toContain(
      "real HTML extraction through summarize-core",
    );

    // Frontmatter title and unmangled generic / autolink syntax
    expect(byPath.get("/raw/agents.md")?.title).toBe("Agents Runtime");
    expect(byPath.get("/raw/agents.md")?.content).toContain(
      "`createAgent<Context>()`",
    );
    expect(byPath.get("/raw/agents.md")?.content).toContain(
      "<https://ai.riavzon.com/agents>",
    );

    // H1 title on Markdown
    expect(byPath.get("/sitemap.md")?.title).toBe("Riavzon Sitemap");
    expect(byPath.get("/sitemap.md")?.content).toContain("`Agent<T>`");

    // Plain-text `# comment` must NOT be mistaken for a Markdown title
    expect(byPath.get("/robots.txt")?.title).toBe(`${baseUrl}/robots.txt`);
    expect(byPath.get("/robots.txt")?.content).toBe(ROBOTS_TXT.trim());

    // XML still works through summarize-core
    expect(byPath.get("/sitemap.xml")?.content).toContain(
      "https://ai.riavzon.com/agents",
    );

    // Raw JSON & RFC 6839 +json preserved verbatim
    expect(
      JSON.parse(byPath.get("/openapi.json")?.content ?? ""),
    ).toStrictEqual(JSON.parse(OPENAPI_JSON));
    expect(
      JSON.parse(byPath.get("/.well-known/api-catalog")?.content ?? ""),
    ).toStrictEqual(JSON.parse(API_CATALOG_JSON));
  });

  it("rejects real binary files, spoofed binaries, and attachments with NotExtractableError", async () => {
    env = await loadConfig({ dialect: "sqlite" });
    const { extractWithSummarize } =
      await import("../handler/summarize/extractWithSummarize.js");
    const { NotExtractableError } =
      await import("../handler/summarize/summarizeErrors.js");

    const pdfErr = await extractWithSummarize(`${baseUrl}/doc.pdf`).catch(
      (err: unknown) => err,
    );
    expect(pdfErr).toBeInstanceOf(NotExtractableError);
    expect((pdfErr as InstanceType<typeof NotExtractableError>).reason).toBe(
      "content-type",
    );

    const pngErr = await extractWithSummarize(`${baseUrl}/logo.png`).catch(
      (err: unknown) => err,
    );
    expect(pngErr).toBeInstanceOf(NotExtractableError);
    expect((pngErr as InstanceType<typeof NotExtractableError>).reason).toBe(
      "content-type",
    );

    const spoofErr = await extractWithSummarize(
      `${baseUrl}/spoofed-pdf.txt`,
    ).catch((err: unknown) => err);
    expect(spoofErr).toBeInstanceOf(NotExtractableError);
    expect((spoofErr as InstanceType<typeof NotExtractableError>).reason).toBe(
      "binary-payload",
    );

    const attachmentErr = await extractWithSummarize(
      `${baseUrl}/download.txt`,
    ).catch((err: unknown) => err);
    expect(attachmentErr).toBeInstanceOf(NotExtractableError);
    expect(
      (attachmentErr as InstanceType<typeof NotExtractableError>).reason,
    ).toBe("content-disposition");
  });

  it("enforces maxTextBytes from configuration on oversized raw text responses", async () => {
    env = await loadConfig({
      dialect: "sqlite",
      overrides: {
        extractor: {
          maxTextBytes: 120,
        },
      },
    });
    const { extractWithSummarize } =
      await import("../handler/summarize/extractWithSummarize.js");

    const result = await extractWithSummarize(`${baseUrl}/large.txt`);

    expect(result.truncated).toBe(true);
    expect(result.raw.content).toBe("word ".repeat(24));
    expect(result.content).toBe("word ".repeat(24).trim());
    expect(result.characters).toBe(119);
  });

  it("returns the HTML article instead of a decorative embedded audio <track> caption", async () => {
    env = await loadConfig({ dialect: "sqlite" });
    const { extractWithSummarize } =
      await import("../handler/summarize/extractWithSummarize.js");

    const hitsBefore = articleWithAudioTrackHits;
    const result = await extractWithSummarize(
      `${baseUrl}/article-with-audio-track`,
    );

    expect(articleWithAudioTrackHits - hitsBefore).toBe(1);
    expect(result.fromTranscript).toBe(false);
    expect(result.transcriptSource).toBeNull();
    expect(result.content).toContain("head of state and head of government");
    expect(result.content).toContain("Article II of the Constitution");
    expect(result.content).not.toContain("Hail to the Chief");
  });

  it("preserves embedded <track> captions on video-only HTML pages", async () => {
    env = await loadConfig({ dialect: "sqlite" });
    const { extractWithSummarize } =
      await import("../handler/summarize/extractWithSummarize.js");

    const result = await extractWithSummarize(
      `${baseUrl}/video-only-with-track`,
    );

    expect(result.fromTranscript).toBe(true);
    expect(result.transcriptSource).toBe("embedded");
    expect(result.content).toContain("distributed systems keynote");
    expect(result.content).toContain("fencing tokens");
  });

  it("still returns the embedded <track> caption when mediaTranscript is prefer", async () => {
    env = await loadConfig({ dialect: "sqlite" });
    const { extractWithSummarize } =
      await import("../handler/summarize/extractWithSummarize.js");

    const result = await extractWithSummarize(
      `${baseUrl}/article-with-audio-track`,
      { mediaTranscript: "prefer" },
    );

    expect(result.fromTranscript).toBe(true);
    expect(result.transcriptSource).toBe("embedded");
    expect(result.content).toContain("Hail to the Chief");
  });

  it("aborts an in-flight HTTP extraction promptly via AbortSignal", async () => {
    env = await loadConfig({ dialect: "sqlite" });
    const { extractWithSummarize } =
      await import("../handler/summarize/extractWithSummarize.js");
    const { extractor } = await import("../extractor.js");
    const { RequestAbortedError } =
      await import("../../../execution/errors.js");

    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 50);

    const startedAt = Date.now();
    await expect(
      extractWithSummarize(`${baseUrl}/slow`, {
        signal: controller.signal,
        timeoutMs: 10_000,
        deadlineMs: 10_000,
      }),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(Date.now() - startedAt).toBeLessThan(2_000);

    const toolController = new AbortController();
    setTimeout(() => {
      toolController.abort();
    }, 50);

    const toolStartedAt = Date.now();
    await expect(
      extractor(false)(
        { urls: [`${baseUrl}/slow`] },
        {
          toolCallId: "abort-int-1",
          callIndex: 1,
          callTotal: 1,
          signal: toolController.signal,
        },
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);
    expect(Date.now() - toolStartedAt).toBeLessThan(2_000);
  });
});

describe.skipIf(localMedia === null)(
  "extractor — local MP3 and MP4 transcription integration (skipped in CI)",
  () => {
    let server: http.Server | undefined;
    let baseUrl = "";
    let tmpDir = "";
    let env: LoadedConfig | undefined;

    beforeAll(async () => {
      if (!localMedia) return;
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "extractor-media-int-"));
      const mp4Path = path.join(tmpDir, "jfk.mp4");
      execFileSync("ffmpeg", [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=320x240:d=11",
        "-i",
        localMedia.sampleWav,
        "-c:v",
        "libx264",
        "-tune",
        "stillimage",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        mp4Path,
      ]);
      const mp3Bytes = fs.readFileSync(localMedia.sampleMp3);
      const mp4Bytes = fs.readFileSync(mp4Path);

      server = http.createServer((req, res) => {
        if (req.url === "/sample.mp3") {
          res.writeHead(200, {
            "Content-Type": "audio/mpeg",
            "Content-Length": mp3Bytes.length,
          });
          res.end(mp3Bytes);
          return;
        }
        if (req.url === "/sample.mp4") {
          res.writeHead(200, {
            "Content-Type": "video/mp4",
            "Content-Length": mp4Bytes.length,
          });
          res.end(mp4Bytes);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });

      await new Promise<void>((resolve) => {
        server?.listen(0, "127.0.0.1", () => {
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address for media test server");
      }
      baseUrl = `http://127.0.0.1:${String(address.port)}`;
    });

    afterEach(async () => {
      await env?.cleanup();
      env = undefined;
    });

    afterAll(async () => {
      const running = server;
      if (running) {
        await new Promise<void>((resolve, reject) => {
          running.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      }
      if (tmpDir) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("transcribes a real .mp3 URL automatically without requiring mediaTranscript override", async () => {
      if (!localMedia) return;
      env = await loadConfig({
        dialect: "sqlite",
        overrides: {
          extractor: {
            ytDlpBin: localMedia.ytDlpBin,
            whisperCppBin: localMedia.whisperCppBin,
            whisperCppModelPath: localMedia.whisperCppModelPath,
          },
        },
      });
      const { extractWithSummarize } =
        await import("../handler/summarize/extractWithSummarize.js");

      const result = await extractWithSummarize(`${baseUrl}/sample.mp3`, {
        minCharacters: 20,
      });

      expect(result.fromTranscript).toBe(true);
      expect(result.transcriptSource).toBe("yt-dlp");
      expect(result.content.toLowerCase()).toContain("fellow americans");
      expect(result.content.toLowerCase()).toContain("country can do for you");
    });

    it("transcribes a real .mp4 video URL automatically via yt-dlp, ffmpeg, and whisper.cpp", async () => {
      if (!localMedia) return;
      env = await loadConfig({
        dialect: "sqlite",
        overrides: {
          extractor: {
            ytDlpBin: localMedia.ytDlpBin,
            whisperCppBin: localMedia.whisperCppBin,
            whisperCppModelPath: localMedia.whisperCppModelPath,
          },
        },
      });
      const { extractWithSummarize } =
        await import("../handler/summarize/extractWithSummarize.js");

      const result = await extractWithSummarize(`${baseUrl}/sample.mp4`, {
        minCharacters: 20,
      });

      expect(result.fromTranscript).toBe(true);
      expect(result.transcriptSource).toBe("yt-dlp");
      expect(result.content.toLowerCase()).toContain("fellow americans");
      expect(result.content.toLowerCase()).toContain("country can do for you");
    });
  },
);

describe.skipIf(isCi)(
  "extractor — live Wikipedia pages (skipped in CI)",
  () => {
    let env: LoadedConfig | undefined;

    afterEach(async () => {
      await env?.cleanup();
      env = undefined;
    });

    it("extracts the real Wikipedia article for President_of_the_United_States instead of Hail to the Chief lyrics", async () => {
      env = await loadConfig({ dialect: "sqlite" });
      const { extractWithSummarize } =
        await import("../handler/summarize/extractWithSummarize.js");

      const result = await extractWithSummarize(
        "https://en.wikipedia.org/wiki/President_of_the_United_States",
      );

      expect(result.fromTranscript).toBe(false);
      expect(result.transcriptSource).toBeNull();
      expect(result.characters).toBeGreaterThan(5_000);
      expect(result.content).toContain("President of the United States");
      expect(result.content.toLowerCase()).toContain("executive branch");
      expect(result.content.toLowerCase()).toContain("head of state");
    }, 30_000);

    it("extracts the real Wikipedia article for List_of_presidents_of_the_United_States", async () => {
      env = await loadConfig({ dialect: "sqlite" });
      const { extractWithSummarize } =
        await import("../handler/summarize/extractWithSummarize.js");

      const result = await extractWithSummarize(
        "https://en.wikipedia.org/wiki/List_of_presidents_of_the_United_States",
      );

      expect(result.fromTranscript).toBe(false);
      expect(result.characters).toBeGreaterThan(5_000);
      expect(result.content).toContain("George Washington");
      expect(result.content).toContain("Donald Trump");
    }, 30_000);
  },
);
