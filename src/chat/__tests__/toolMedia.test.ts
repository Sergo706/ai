import type { ChatCompletionMessageParam } from "openai/resources";
import { describe, expect, it } from "vitest";
import { buildToolMediaMessage } from "~/chat/media/buildToolMediaMessage";
import {
  imageMarkerFromPart,
  isToolMediaMessage,
  renderToolResult,
  TOOL_MEDIA_MESSAGE_PREFIX,
} from "~/chat/media/utils";
import type { ParsedFilePart } from "~/types/MessageContent";
import {
  GIF_BYTES,
  JPEG_BYTES,
  makeImagePart,
  makeToolMediaImage,
  PNG_BYTES,
} from "~~/test/test-utils/media";

describe("imageMarkerFromPart", () => {
  it("extracts MIME type and exact decoded byte length from a base64 data URI", () => {
    const png = makeImagePart(PNG_BYTES);
    expect(imageMarkerFromPart(png)).toBe(
      `<image mimeType="image/png" bytes="${String(PNG_BYTES.byteLength)}" />`,
    );

    const jpg = makeImagePart(JPEG_BYTES, { mimeType: "image/jpeg" });
    expect(imageMarkerFromPart(jpg)).toBe(
      `<image mimeType="image/jpeg" bytes="${String(JPEG_BYTES.byteLength)}" />`,
    );
  });

  it("falls back to application/octet-stream and 0 bytes for remote URLs", () => {
    expect(
      imageMarkerFromPart({
        type: "image_url",
        image_url: { url: "https://example.com/a.png", detail: "auto" },
      }),
    ).toBe('<image mimeType="application/octet-stream" bytes="0" />');
  });
});

describe("renderToolResult", () => {
  it("combines handler text and text parts while separating image parts", () => {
    const png = makeImagePart(PNG_BYTES, { detail: "low" });
    const parts: ParsedFilePart[] = [
      { type: "text", text: '<file name="a.txt">\nhi\n</file>' },
      { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
      png,
    ];

    expect(renderToolResult("summary", parts)).toStrictEqual({
      text: 'summary\n\n<file name="a.txt">\nhi\n</file>\n\n<image mimeType="image/png" bytes="70" />',
      images: [png],
    });
  });

  it("omits empty or whitespace-only handler text so parts do not start with blank lines", () => {
    const parts: ParsedFilePart[] = [
      { type: "text", text: '<file name="a.txt">\nbody\n</file>' },
    ];

    expect(renderToolResult("", parts)).toStrictEqual({
      text: '<file name="a.txt">\nbody\n</file>',
      images: [],
    });
    expect(renderToolResult("   \n\t ", parts)).toStrictEqual({
      text: '<file name="a.txt">\nbody\n</file>',
      images: [],
    });
  });

  it("handles omitted parts and empty result", () => {
    expect(renderToolResult("only text")).toStrictEqual({
      text: "only text",
      images: [],
    });
    expect(renderToolResult("")).toStrictEqual({ text: "", images: [] });
  });
});

describe("buildToolMediaMessage", () => {
  it("returns undefined for an empty list or non-positive maxImages cap", () => {
    const one = [makeToolMediaImage("snap", "c1")];

    expect(buildToolMediaMessage([])).toBeUndefined();
    expect(buildToolMediaMessage(one, { maxImages: 0 })).toBeUndefined();
    expect(buildToolMediaMessage(one, { maxImages: -3 })).toBeUndefined();
  });

  it("batches multiple images, deduplicates tool names, and formats round label", () => {
    const img1 = makeImagePart(PNG_BYTES, { detail: "low" });
    const img2 = makeImagePart(JPEG_BYTES, {
      mimeType: "image/jpeg",
      detail: "auto",
    });
    const img3 = makeImagePart(GIF_BYTES, {
      mimeType: "image/gif",
      detail: "high",
    });

    const msg = buildToolMediaMessage(
      [
        makeToolMediaImage("chrome_shot", "c1", img1),
        makeToolMediaImage("chrome_shot", "c2", img2),
        makeToolMediaImage("ffmpeg_look", "c3", img3),
      ],
      { round: 2 },
    );

    expect(msg).toStrictEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Tool image output from round 2 from chrome_shot, ffmpeg_look. Inspect these images to continue your task:]",
        },
        img1,
        img2,
        img3,
      ],
    });
  });

  it("caps images, floors fractional caps, adds omitted count note, and overrides detail", () => {
    const images = [
      makeToolMediaImage(
        "toolA",
        "c1",
        makeImagePart(PNG_BYTES, { detail: "auto" }),
      ),
      makeToolMediaImage(
        "toolB",
        "c2",
        makeImagePart(JPEG_BYTES, { mimeType: "image/jpeg", detail: "auto" }),
      ),
      makeToolMediaImage(
        "toolC",
        "c3",
        makeImagePart(GIF_BYTES, { mimeType: "image/gif", detail: "auto" }),
      ),
    ];

    const msg = buildToolMediaMessage(images, {
      maxImages: 1.9,
      round: 1,
      detail: "high",
    });

    expect(msg).toStrictEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Tool image output from round 1 from toolA (2 additional image(s) omitted by the image cap). Inspect these images to continue your task:]",
        },
        {
          type: "image_url",
          image_url: { url: images[0].part.image_url.url, detail: "high" },
        },
      ],
    });
  });
});

describe("isToolMediaMessage", () => {
  it("identifies synthetic tool media user messages in array or string form", () => {
    const built = buildToolMediaMessage([makeToolMediaImage("snap", "c1")]);
    expect(isToolMediaMessage(built)).toBe(true);
    expect(
      isToolMediaMessage({
        role: "user",
        content: `${TOOL_MEDIA_MESSAGE_PREFIX} from snap]`,
      }),
    ).toBe(true);
  });

  it("rejects undefined, non-user roles, empty arrays, image-first arrays, and ordinary prompts", () => {
    const cases: (ChatCompletionMessageParam | undefined)[] = [
      undefined,
      { role: "system", content: `${TOOL_MEDIA_MESSAGE_PREFIX} spoof` },
      { role: "assistant", content: `${TOOL_MEDIA_MESSAGE_PREFIX} spoof` },
      {
        role: "tool",
        tool_call_id: "c1",
        content: `${TOOL_MEDIA_MESSAGE_PREFIX} spoof`,
      },
      { role: "user", content: "ordinary user message" },
      { role: "user", content: [] },
      { role: "user", content: [makeImagePart(PNG_BYTES)] },
      {
        role: "user",
        content: [{ type: "text", text: "[USER MESSAGE]\nhi" }],
      },
    ];

    for (const candidate of cases) {
      expect(isToolMediaMessage(candidate)).toBe(false);
    }
  });
});
