import { describe, expect, it } from "vitest";

import { buildUserContent } from "../messageContent";
import type { ParsedFilePart } from "../../types/MessageContent";

const textPart = (text: string): ParsedFilePart => ({ type: "text", text });
const imagePart = (url: string): ParsedFilePart => ({
  type: "image_url",
  image_url: { url, detail: "auto" },
});

describe("buildUserContent", () => {
  it("returns the message when there are no parts", () => {
    expect(buildUserContent([], "hello")).toBe("hello");
  });

  it("joins text-only parts into one string", () => {
    expect(
      buildUserContent(
        [
          textPart("<file>a</file>"),
          textPart("<video_transcript>b</video_transcript>"),
        ],
        "hello",
      ),
    ).toBe(
      "<file>a</file>\n\n<video_transcript>b</video_transcript>\n\n[USER MESSAGE]\nhello",
    );
  });

  it("returns content parts when an image is present", () => {
    expect(
      buildUserContent(
        [textPart("<file>a</file>"), imagePart("data:image/png;base64,AA==")],
        "hello",
      ),
    ).toEqual([
      { type: "text", text: "<file>a</file>" },
      {
        type: "image_url",
        image_url: { url: "data:image/png;base64,AA==", detail: "auto" },
      },
      { type: "text", text: "[USER MESSAGE]\nhello" },
    ]);
  });
});
