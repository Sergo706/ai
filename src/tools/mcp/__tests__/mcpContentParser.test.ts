import { Buffer } from "node:buffer";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createMcpToolset,
  type McpContentParserOptions,
} from "~/tools/mcp/index.js";
import { libLog } from "~~/test/test-utils/logger.js";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
import { PNG_BYTES, makePdf, makeXlsx } from "~~/test/test-utils/media.js";
import {
  clearWhisperConfig,
  describeIfWhisper,
  installWhisperConfig,
  itIfWhisper,
  makeSpeechWav,
  readWhisperConfig,
  restoreWhisperConfig,
} from "~~/test/test-utils/whisper.js";

const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const servers: McpServerHandle[] = [];

function track(handle: McpServerHandle): McpServerHandle {
  servers.push(handle);
  return handle;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

function toBase64(data: Buffer | string): string {
  return Buffer.from(data).toString("base64");
}

function resource(
  uri: string,
  mimeType: string,
  data: Buffer | string,
): Record<string, unknown> {
  return {
    type: "resource",
    resource: { uri, mimeType, blob: toBase64(data) },
  };
}

async function callTool(
  content: readonly Record<string, unknown>[],
  contentParsers?: McpContentParserOptions,
  structured?: unknown,
): Promise<unknown> {
  const server = track(
    await startMcpServer({
      tools: [
        {
          name: "tool",
          content,
          ...(structured === undefined ? {} : { structured }),
        },
      ],
    }),
  );
  const toolset = await createMcpToolset([
    contentParsers === undefined
      ? { url: server.url }
      : { url: server.url, contentParsers },
  ]);

  try {
    const handler = toolset.specs[0].make({ userId: "u" });
    return await handler({}, { toolCallId: "c1", callIndex: 1, callTotal: 1 });
  } finally {
    await toolset.close();
  }
}

describe("[mcp] binary content blocks", () => {
  it("renders an image block as a marker with the detected type and size", async () => {
    const output = await callTool([
      { type: "text", text: "chart follows" },
      { type: "image", data: toBase64(PNG_BYTES), mimeType: "image/png" },
    ]);

    expect(output).toBe(
      'chart follows\n<image mimeType="image/png" bytes="70" />',
    );
  });

  it("detects the real image type instead of trusting the declared MIME type", async () => {
    const output = await callTool([
      { type: "image", data: toBase64(PNG_BYTES), mimeType: "image/jpeg" },
    ]);

    expect(output).toBe('<image mimeType="image/png" bytes="70" />');
  });

  it("skips image bytes that are not an image and warns", async () => {
    const output = await callTool([
      { type: "text", text: "kept" },
      { type: "image", data: toBase64("not an image"), mimeType: "image/png" },
    ]);

    expect(output).toBe("kept");
    expect(libLog.warn).toHaveBeenCalledWith(
      {
        filename: "image_0",
        reason: "Unrecognized or non-image binary format",
      },
      "[mcp] Skipped an image content block",
    );
  });

  it("applies per-parser image options", async () => {
    const output = await callTool(
      [{ type: "image", data: toBase64(PNG_BYTES), mimeType: "image/png" }],
      { images: { enabled: true, allowedMimes: ["image/gif"] } },
    );

    expect(output).toBe("");
    expect(libLog.warn).toHaveBeenCalledWith(
      {
        filename: "image_0",
        reason:
          'Unsupported image format "image/png" for LLM input (allowed: image/gif)',
      },
      "[mcp] Skipped an image content block",
    );
  });

  it("parses a text resource blob into a file tag", async () => {
    const output = await callTool([
      resource("file:///docs/notes.txt", "text/plain", "hello from blob"),
    ]);

    expect(output).toBe('<file name="notes.txt">\nhello from blob\n</file>');
  });

  it("decodes a percent-encoded resource name and escapes it in the tag", async () => {
    const output = await callTool([
      resource("file:///docs/a%26b%22.txt", "text/plain", "body"),
    ]);

    expect(output).toBe('<file name="a&amp;b&quot;.txt">\nbody\n</file>');
  });

  it("converts a CSV resource blob to a markdown table", async () => {
    const output = await callTool([
      resource("file:///data/rows.csv", "text/csv", "name,age\nalice,30\n"),
    ]);

    expect(output).toBe(
      '<file name="rows.csv">\n| name | age |\n| --- | --- |\n| alice | 30 |\n\n</file>',
    );
  });

  it("renders an XLSX resource blob as a markdown table", async () => {
    const bytes = await makeXlsx([
      ["name", "age"],
      ["alice", 30],
    ]);

    const output = await callTool([
      resource("file:///data/rows.xlsx", XLSX_MIME, bytes),
    ]);

    expect(output).toBe(
      '<file name="rows.xlsx">\n| name | age |\n| --- | --- |\n| alice | 30 |\n\n</file>',
    );
  });

  it("extracts a PDF resource blob", async () => {
    const pdf = await makePdf(["Page one body"]);
    const output = await callTool([
      resource("file:///docs/report.pdf", "application/pdf", pdf),
    ]);

    const text = String(output);
    expect(text.startsWith('<file name="report.pdf">\n## PDF Metadata\n')).toBe(
      true,
    );
    expect(text).toContain("- Total Pages: 1");
    expect(text).toContain("Page one body");
    expect(text.endsWith("\n</file>")).toBe(true);
  });

  it("parses an image block even when the server mirrors it in structuredContent", async () => {
    const image = {
      type: "image",
      data: toBase64(PNG_BYTES),
      mimeType: "image/png",
    };
    const output = await callTool([image], undefined, { content: [image] });

    expect(output).toBe('<image mimeType="image/png" bytes="70" />');
  });

  it("parses a resource blob even when the server mirrors it in structuredContent", async () => {
    const blob = resource(
      "file:///docs/notes.txt",
      "text/plain",
      "hello from blob",
    );
    const output = await callTool([blob], undefined, {
      content: [blob.resource],
    });

    expect(output).toBe('<file name="notes.txt">\nhello from blob\n</file>');
  });

  it("keeps text structuredContent in preference to the text block", async () => {
    const output = await callTool(
      [{ type: "text", text: "ignored" }],
      undefined,
      { content: "preferred" },
    );

    expect(output).toEqual({ content: "preferred" });
  });

  it("keeps inline resource text and drops blob resources without a MIME type", async () => {
    const output = await callTool([
      {
        type: "resource",
        resource: { uri: "file:///docs/a.txt", text: "inline text" },
      },
      {
        type: "resource",
        resource: { uri: "file:///docs/b.bin", blob: toBase64("bytes") },
      },
    ]);

    expect(output).toBe("inline text");
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("parses a document type that the per-parser config adds", async () => {
    const output = await callTool(
      [resource("file:///data/reply.json", "application/json", '{"ok":true}')],
      { documents: { enabled: true, mimeTypes: ["application/json"] } },
    );

    expect(output).toBe('<file name="reply.json">\n{"ok":true}\n</file>');
  });

  it("routes an image resource blob through the image parser with its name", async () => {
    const output = await callTool([
      resource("file:///charts/chart.png", "image/png", PNG_BYTES),
    ]);

    expect(output).toBe(
      '<image name="chart.png" mimeType="image/png" bytes="70" />',
    );
  });

  it("skips an unparseable resource blob and warns instead of failing the call", async () => {
    const output = await callTool([
      { type: "text", text: "before" },
      resource("file:///docs/archive.zip", "application/zip", "PK\u0003\u0004"),
      { type: "text", text: "after" },
    ]);

    expect(output).toBe("before\nafter");
    expect(libLog.warn).toHaveBeenCalledWith(
      {
        err: expect.any(Error) as Error,
        name: "archive.zip",
        mimeType: "application/zip",
      },
      "[mcp] Skipped an unparseable resource blob",
    );
  });

  it("drops every binary block when the master switch is off", async () => {
    const output = await callTool(
      [
        { type: "text", text: "kept" },
        { type: "image", data: toBase64(PNG_BYTES), mimeType: "image/png" },
        { type: "audio", data: toBase64("audio"), mimeType: "audio/wav" },
        resource("file:///docs/notes.txt", "text/plain", "blob"),
      ],
      { enabled: false },
    );

    expect(output).toBe("kept");
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("disables one parser without touching the others", async () => {
    const output = await callTool(
      [
        { type: "image", data: toBase64(PNG_BYTES), mimeType: "image/png" },
        resource("file:///docs/notes.txt", "text/plain", "hello"),
      ],
      { images: { enabled: false } },
    );

    expect(output).toBe('<file name="notes.txt">\nhello\n</file>');
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("skips audio with a warning when whisper is not configured", async () => {
    const state = readWhisperConfig();
    clearWhisperConfig();

    try {
      const output = await callTool([
        { type: "text", text: "kept" },
        { type: "audio", data: toBase64("not audio"), mimeType: "audio/wav" },
      ]);

      expect(output).toBe("kept");
      expect(libLog.warn).toHaveBeenCalledWith(
        { audio: 1 },
        "[mcp] whisper.cpp is not configured; skipping audio content blocks",
      );
    } finally {
      restoreWhisperConfig(state);
    }
  });
});

describeIfWhisper("[mcp] audio content blocks", () => {
  let speech: Buffer;
  let original = readWhisperConfig();

  beforeAll(async () => {
    original = readWhisperConfig();
    installWhisperConfig();
    speech = await makeSpeechWav("the quick brown fox jumps over the lazy dog");
  });

  afterAll(() => {
    restoreWhisperConfig(original);
  });

  itIfWhisper("transcribes an audio block into a transcript tag", async () => {
    const output = await callTool(
      [{ type: "audio", data: toBase64(speech), mimeType: "audio/wav" }],
      { audio: { enabled: true, fetchRemoteUrls: false } },
    );

    const text = String(output);
    expect(text.startsWith('<video_transcript name="audio">\n')).toBe(true);
    expect(text.toLowerCase()).toContain("quick brown fox");
    expect(text.endsWith("\n</video_transcript>")).toBe(true);
  });
});
