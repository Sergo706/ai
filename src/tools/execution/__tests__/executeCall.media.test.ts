import { describe, expect, it, vi } from "vitest";
import { toolResult } from "~/tools/toolResult";
import type {
  ToolCall,
  ToolExecutionContext,
} from "~/types/ToolExecutionTypes";
import { estimateTextTokens } from "~/utils/messageTokens";
import { truncateTextByTokens } from "~/utils/truncateTextByTokens";
import {
  makeFile,
  makeImagePart,
  PNG_BYTES,
  toDataUri,
} from "~~/test/test-utils/media";
import { parseToolError } from "~~/test/test-utils/tools";
import { RequestAbortedError } from "../errors";
import { executeToolCallWithMedia } from "../executeCall";
import { toolError } from "../protocol";

const context: ToolExecutionContext = {
  toolCallId: "call_1",
  callIndex: 1,
  callTotal: 1,
};

function call(name: string, args = "{}"): ToolCall {
  return {
    id: "call_1",
    type: "function",
    function: { name, arguments: args },
  };
}

const allowed = new Set(["inspect"]);

describe("executeToolCallWithMedia — resolution and serialization", () => {
  it("runs serializeForModel on unwrapped ToolMediaOutput content and separates text and image channels", async () => {
    const serializeForModel = vi.fn(
      (value: unknown) => `STATUS:${(value as { status: string }).status}`,
    );

    const out = await executeToolCallWithMedia(
      call("inspect"),
      allowed,
      undefined,
      {
        inspect: () =>
          toolResult(
            { status: "ok" },
            { files: [{ type: "image", source: PNG_BYTES }] },
          ),
      },
      context,
      {
        serializeForModel,
        media: { images: { enabled: true, detail: "low" } },
      },
    );

    expect(serializeForModel).toHaveBeenCalledWith({ status: "ok" });
    expect(out).toStrictEqual({
      result: "STATUS:ok",
      parts: [
        { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
        {
          type: "image_url",
          image_url: { url: toDataUri("image/png", PNG_BYTES), detail: "low" },
        },
      ],
      content: 'STATUS:ok\n\n<image mimeType="image/png" bytes="70" />',
      images: [
        {
          type: "image_url",
          image_url: { url: toDataUri("image/png", PNG_BYTES), detail: "low" },
        },
      ],
    });
  });

  it("handles empty primary content with parsed document parts cleanly", async () => {
    const out = await executeToolCallWithMedia(
      call("inspect"),
      allowed,
      undefined,
      {
        inspect: () =>
          toolResult("", {
            files: [
              {
                type: "document",
                source: makeFile("doc.txt", "text/plain", "hello world"),
              },
            ],
          }),
      },
      context,
      { media: { documents: { enabled: true } } },
    );

    expect(out).toStrictEqual({
      result: "",
      parts: [
        { type: "text", text: '<file name="doc.txt">\nhello world\n</file>' },
      ],
      content: '<file name="doc.txt">\nhello world\n</file>',
      images: [],
    });
  });

  it("propagates RequestAbortedError thrown during file parsing", async () => {
    const controller = new AbortController();
    await expect(
      executeToolCallWithMedia(
        call("inspect"),
        allowed,
        undefined,
        {
          inspect: () => {
            controller.abort();
            return toolResult("ok", {
              files: [{ type: "image", source: PNG_BYTES }],
            });
          },
        },
        { ...context, signal: controller.signal },
        { media: { images: { enabled: true } } },
      ),
    ).rejects.toBeInstanceOf(RequestAbortedError);
  });
});

describe("executeToolCallWithMedia — maxResultTokens with attachment parts", () => {
  it("leaves result and parts untouched when combined text fits within maxResultTokens", async () => {
    const img = makeImagePart(PNG_BYTES);
    const out = await executeToolCallWithMedia(
      call("inspect"),
      allowed,
      undefined,
      {
        inspect: () =>
          toolResult("short", {
            parts: [
              { type: "text", text: '<file name="a.txt">\nbody\n</file>' },
              img,
            ],
          }),
      },
      context,
      {
        maxResultTokens: 500,
        charsPerToken: 1,
        media: { images: { enabled: true } },
      },
    );

    expect(out.result).toBe("short");
    expect(out.parts).toStrictEqual([
      { type: "text", text: '<file name="a.txt">\nbody\n</file>' },
      img,
    ]);
    expect(out.content).toBe('short\n\n<file name="a.txt">\nbody\n</file>');
  });

  it("caps oversized document parts when primary content is empty (MCP document path)", async () => {
    const bigDoc = `<file name="big.txt">\n${"d".repeat(2_000)}\n</file>`;
    const out = await executeToolCallWithMedia(
      call("inspect"),
      allowed,
      undefined,
      {
        inspect: () =>
          toolResult("", { parts: [{ type: "text", text: bigDoc }] }),
      },
      context,
      { maxResultTokens: 300, charsPerToken: 1 },
    );

    const expected = truncateTextByTokens(bigDoc, 300, {
      charsPerToken: 1,
      label: "inspect",
    }).text;

    expect(out.result).toBe("");
    expect(out.parts).toStrictEqual([{ type: "text", text: expected }]);
    expect(out.content).toBe(expected);
    expect(estimateTextTokens(out.content, 1)).toBeLessThanOrEqual(300);
  });

  it("preserves small result, image marker, and image_url parts while capping an oversized document part", async () => {
    const marker = '<image mimeType="image/png" bytes="70" />';
    const img = makeImagePart(PNG_BYTES, { detail: "high" });
    const hugePdf = `<file name="manual.pdf">\n${"p".repeat(4_000)}\n</file>`;

    const out = await executeToolCallWithMedia(
      call("inspect"),
      allowed,
      undefined,
      {
        inspect: () =>
          toolResult("summary", {
            parts: [
              { type: "text", text: marker },
              img,
              { type: "text", text: hugePdf },
            ],
          }),
      },
      context,
      {
        maxResultTokens: 350,
        charsPerToken: 1,
        media: { images: { enabled: true } },
      },
    );

    expect(out.result).toBe("summary");
    expect(out.parts[0]).toStrictEqual({ type: "text", text: marker });
    expect(out.parts[1]).toStrictEqual(img);
    expect(out.parts[2]?.type).toBe("text");
    if (out.parts[2]?.type === "text") {
      expect(out.parts[2].text).toContain("[... inspect truncated ~");
    }
    expect(out.images).toStrictEqual([img]);
    expect(estimateTextTokens(out.content, 1)).toBeLessThanOrEqual(350);
  });

  it("truncates both oversized primary text and oversized document parts within the combined cap", async () => {
    const out = await executeToolCallWithMedia(
      call("inspect"),
      allowed,
      undefined,
      {
        inspect: () =>
          toolResult("r".repeat(1_500), {
            parts: [
              {
                type: "text",
                text: `<file name="big.txt">\n${"f".repeat(1_500)}\n</file>`,
              },
            ],
          }),
      },
      context,
      { maxResultTokens: 400, charsPerToken: 1 },
    );

    expect(out.result).toContain("[... inspect truncated ~");
    expect(out.parts[0]?.type).toBe("text");
    if (out.parts[0]?.type === "text") {
      expect(out.parts[0].text).toContain("[... inspect truncated ~");
    }
    expect(estimateTextTokens(out.content, 1)).toBeLessThanOrEqual(400);
  });

  it("keeps a capped error envelope valid JSON even when attachment text parts are present", async () => {
    const out = await executeToolCallWithMedia(
      call("inspect"),
      allowed,
      undefined,
      {
        inspect: () =>
          toolResult(toolError("TOO_LARGE", "e".repeat(1_000)), {
            parts: [{ type: "text", text: "p".repeat(1_000) }],
          }),
      },
      context,
      { maxResultTokens: 320, charsPerToken: 1 },
    );

    expect(parseToolError(out.result)).toStrictEqual({
      code: "TOO_LARGE",
      message: expect.stringContaining("[... inspect truncated ~") as unknown,
    });
    expect(estimateTextTokens(out.content, 1)).toBeLessThanOrEqual(320);
  });

  it("drops overflowing trailing text parts under an ultra-tiny budget while preserving image_url parts", async () => {
    const img = makeImagePart(PNG_BYTES);
    const out = await executeToolCallWithMedia(
      call("inspect"),
      allowed,
      undefined,
      {
        inspect: () =>
          toolResult("primary text", {
            parts: [
              { type: "text", text: "part one" },
              { type: "text", text: "part two" },
              img,
            ],
          }),
      },
      context,
      {
        maxResultTokens: 3,
        charsPerToken: 1,
        media: { images: { enabled: true } },
      },
    );

    expect(estimateTextTokens(out.content, 1)).toBeLessThanOrEqual(3);
    expect(out.images).toStrictEqual([img]);
    expect(out.parts.filter((part) => part.type === "image_url")).toStrictEqual(
      [img],
    );
  });
});
