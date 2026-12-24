import { Buffer } from "node:buffer";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createMcpToolset,
  type McpContentParserOptions,
} from "~/tools/mcp/index.js";
import { isToolMediaOutput, type ToolMediaOutput } from "~/tools/toolResult.js";
import { libLog } from "~~/test/test-utils/logger.js";
import {
  type McpServerHandle,
  startMcpServer,
} from "~~/test/test-utils/mcpServer.js";
import {
  PNG_BYTES,
  makePdf,
  makeXlsx,
  toDataUri,
} from "~~/test/test-utils/media.js";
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

function expectMediaOutput(value: unknown): ToolMediaOutput {
  expect(isToolMediaOutput(value)).toBe(true);
  return value as ToolMediaOutput;
}

async function callTool(
  content: readonly Record<string, unknown>[],
  contentParsers?: McpContentParserOptions,
  structured?: unknown,
  isError?: boolean,
): Promise<unknown> {
  const server = track(
    await startMcpServer({
      tools: [
        {
          name: "tool",
          content,
          ...(structured === undefined ? {} : { structured }),
          ...(isError === undefined ? {} : { isError }),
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
  it("returns a ToolMediaOutput with text content, image marker, and image_url part", async () => {
    const output = expectMediaOutput(
      await callTool([
        { type: "text", text: "chart follows" },
        { type: "image", data: toBase64(PNG_BYTES), mimeType: "image/png" },
      ]),
    );

    expect(output.content).toBe("chart follows");
    expect(output.files).toBeUndefined();
    expect(output.parts).toStrictEqual([
      { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
      {
        type: "image_url",
        image_url: {
          url: toDataUri("image/png", PNG_BYTES),
          detail: "auto",
        },
      },
    ]);
  });

  it("detects the real image type instead of trusting the declared MIME type", async () => {
    const output = expectMediaOutput(
      await callTool([
        { type: "image", data: toBase64(PNG_BYTES), mimeType: "image/jpeg" },
      ]),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
      {
        type: "image_url",
        image_url: {
          url: toDataUri("image/png", PNG_BYTES),
          detail: "auto",
        },
      },
    ]);
  });

  it("skips image bytes that are not an image and warns", async () => {
    const output = await callTool([
      { type: "text", text: "kept" },
      { type: "image", data: toBase64("not an image"), mimeType: "image/png" },
    ]);

    expect(isToolMediaOutput(output)).toBe(false);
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

    expect(isToolMediaOutput(output)).toBe(false);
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

  it("parses a text resource blob into a file text part", async () => {
    const output = expectMediaOutput(
      await callTool([
        resource("file:///docs/notes.txt", "text/plain", "hello from blob"),
      ]),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      {
        type: "text",
        text: '<file name="notes.txt">\nhello from blob\n</file>',
      },
    ]);
  });

  it("decodes a percent-encoded resource name and escapes it in the tag", async () => {
    const output = expectMediaOutput(
      await callTool([
        resource("file:///docs/a%26b%22.txt", "text/plain", "body"),
      ]),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      {
        type: "text",
        text: '<file name="a&amp;b&quot;.txt">\nbody\n</file>',
      },
    ]);
  });

  it("converts a CSV resource blob to a markdown table part", async () => {
    const output = expectMediaOutput(
      await callTool([
        resource("file:///data/rows.csv", "text/csv", "name,age\nalice,30\n"),
      ]),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      {
        type: "text",
        text: '<file name="rows.csv">\n| name | age |\n| --- | --- |\n| alice | 30 |\n\n</file>',
      },
    ]);
  });

  it("renders an XLSX resource blob as a markdown table part", async () => {
    const bytes = await makeXlsx([
      ["name", "age"],
      ["alice", 30],
    ]);

    const output = expectMediaOutput(
      await callTool([resource("file:///data/rows.xlsx", XLSX_MIME, bytes)]),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      {
        type: "text",
        text: '<file name="rows.xlsx">\n| name | age |\n| --- | --- |\n| alice | 30 |\n\n</file>',
      },
    ]);
  });

  it("extracts a PDF resource blob into a file text part", async () => {
    const pdf = await makePdf(["Page one body"]);
    const output = expectMediaOutput(
      await callTool([
        resource("file:///docs/report.pdf", "application/pdf", pdf),
      ]),
    );

    expect(output.content).toBe("");
    expect(output.parts).toHaveLength(1);
    const part = output.parts?.[0];
    expect(part?.type).toBe("text");
    const text = part?.type === "text" ? part.text : "";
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
    const output = expectMediaOutput(
      await callTool([image], undefined, { content: [image] }),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
      {
        type: "image_url",
        image_url: {
          url: toDataUri("image/png", PNG_BYTES),
          detail: "auto",
        },
      },
    ]);
  });

  it("parses a resource blob even when the server mirrors it in structuredContent", async () => {
    const blob = resource(
      "file:///docs/notes.txt",
      "text/plain",
      "hello from blob",
    );
    const output = expectMediaOutput(
      await callTool([blob], undefined, {
        content: [blob.resource],
      }),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      {
        type: "text",
        text: '<file name="notes.txt">\nhello from blob\n</file>',
      },
    ]);
  });

  it("keeps text structuredContent in preference to the text block", async () => {
    const output = await callTool(
      [{ type: "text", text: "ignored" }],
      undefined,
      { content: "preferred" },
    );

    expect(isToolMediaOutput(output)).toBe(false);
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

    expect(isToolMediaOutput(output)).toBe(false);
    expect(output).toBe("inline text");
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("parses a document type that the per-parser config adds", async () => {
    const output = expectMediaOutput(
      await callTool(
        [
          resource(
            "file:///data/reply.json",
            "application/json",
            '{"ok":true}',
          ),
        ],
        { documents: { enabled: true, mimeTypes: ["application/json"] } },
      ),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      {
        type: "text",
        text: '<file name="reply.json">\n{"ok":true}\n</file>',
      },
    ]);
  });

  it("routes an image resource blob through the image parser with its name", async () => {
    const output = expectMediaOutput(
      await callTool([
        resource("file:///charts/chart.png", "image/png", PNG_BYTES),
      ]),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      {
        type: "text",
        text: '<image name="chart.png" mimeType="image/png" bytes="70" />',
      },
      {
        type: "image_url",
        image_url: {
          url: toDataUri("image/png", PNG_BYTES),
          detail: "auto",
        },
      },
    ]);
  });

  it("skips an unparseable resource blob and warns instead of failing the call", async () => {
    const output = await callTool([
      { type: "text", text: "before" },
      resource("file:///docs/archive.zip", "application/zip", "PK\u0003\u0004"),
      { type: "text", text: "after" },
    ]);

    expect(isToolMediaOutput(output)).toBe(false);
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

    expect(isToolMediaOutput(output)).toBe(false);
    expect(output).toBe("kept");
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("disables one parser without touching the others", async () => {
    const output = expectMediaOutput(
      await callTool(
        [
          { type: "image", data: toBase64(PNG_BYTES), mimeType: "image/png" },
          resource("file:///docs/notes.txt", "text/plain", "hello"),
        ],
        { images: { enabled: false } },
      ),
    );

    expect(output.content).toBe("");
    expect(output.parts).toStrictEqual([
      {
        type: "text",
        text: '<file name="notes.txt">\nhello\n</file>',
      },
    ]);
    expect(libLog.warn).not.toHaveBeenCalled();
  });

  it("keeps resource_link text in content alongside parsed binary parts", async () => {
    const output = expectMediaOutput(
      await callTool([
        {
          type: "resource_link",
          uri: "file:///docs/spec.md",
          name: "Spec",
          description: "API specification",
        },
        { type: "image", data: toBase64(PNG_BYTES), mimeType: "image/png" },
      ]),
    );

    expect(output.content).toBe("Spec file:///docs/spec.md: API specification");
    expect(output.parts).toStrictEqual([
      { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
      {
        type: "image_url",
        image_url: {
          url: toDataUri("image/png", PNG_BYTES),
          detail: "auto",
        },
      },
    ]);
  });

  it("keeps error tool responses on the text-only error envelope path without parsing binaries", async () => {
    const output = await callTool(
      [
        { type: "text", text: "capture failed" },
        { type: "image", data: toBase64(PNG_BYTES), mimeType: "image/png" },
      ],
      undefined,
      undefined,
      true,
    );

    expect(isToolMediaOutput(output)).toBe(false);
    expect(JSON.parse(String(output))).toStrictEqual({
      error: { code: "MCP_TOOL_ERROR", message: "capture failed" },
    });
  });

  it("keeps readResource flattened to plain text even for image and document blobs", async () => {
    const server = track(
      await startMcpServer({
        tools: [],
        resources: [
          {
            uri: "file:///charts/frame.png",
            name: "frame.png",
            mimeType: "image/png",
          },
        ],
        resourceContents: {
          "file:///charts/frame.png": [
            {
              uri: "file:///charts/frame.png",
              mimeType: "image/png",
              blob: toBase64(PNG_BYTES),
            },
          ],
        },
      }),
    );
    const toolset = await createMcpToolset([{ url: server.url }]);

    try {
      const res = await toolset.readResource("file:///charts/frame.png");
      expect(res.text).toBe(
        '<image name="frame.png" mimeType="image/png" bytes="70" />',
      );
    } finally {
      await toolset.close();
    }
  });

  it("skips audio with a warning when whisper is not configured", async () => {
    const state = readWhisperConfig();
    clearWhisperConfig();

    try {
      const output = await callTool([
        { type: "text", text: "kept" },
        { type: "audio", data: toBase64("not audio"), mimeType: "audio/wav" },
      ]);

      expect(isToolMediaOutput(output)).toBe(false);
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

  itIfWhisper("transcribes an audio block into a transcript part", async () => {
    const output = expectMediaOutput(
      await callTool(
        [{ type: "audio", data: toBase64(speech), mimeType: "audio/wav" }],
        { audio: { enabled: true, fetchRemoteUrls: false } },
      ),
    );

    expect(output.content).toBe("");
    expect(output.parts).toHaveLength(1);
    const part = output.parts?.[0];
    expect(part?.type).toBe("text");
    const text = part?.type === "text" ? part.text : "";
    expect(text.startsWith('<video_transcript name="audio">\n')).toBe(true);
    expect(text.toLowerCase()).toContain("quick brown fox");
    expect(text.endsWith("\n</video_transcript>")).toBe(true);
  });
});
