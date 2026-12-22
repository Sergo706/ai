import { describe, expect, it } from "vitest";
import { makeToolRound } from "~~/test/test-utils/tools";
import { contentText, flattenRounds } from "../utils";

describe("contentText", () => {
  it("returns a string unchanged", () => {
    expect(contentText("hello")).toBe("hello");
  });

  it("joins text parts with newlines", () => {
    expect(
      contentText([
        { type: "text", text: "a" },
        { type: "text", text: "b" },
      ]),
    ).toBe("a\nb");
  });

  it("maps non-text and malformed parts to empty strings", () => {
    expect(
      contentText([
        { type: "text", text: "a" },
        { type: "image_url", image_url: { url: "https://x/y.png" } },
        { type: "text", text: 42 },
        null,
        "loose",
        { type: "text", text: "b" },
      ]),
    ).toBe("a\n\n\n\n\nb");
  });

  it.each([null, undefined, 7, { text: "not an array" }])(
    "returns an empty string for %j",
    (value) => {
      expect(contentText(value)).toBe("");
    },
  );

  it("returns an empty string for an empty part list", () => {
    expect(contentText([])).toBe("");
  });
});

describe("flattenRounds", () => {
  it("returns an empty list for no rounds", () => {
    expect(flattenRounds([])).toEqual([]);
  });

  it("emits each assistant message followed by its tool results, in order", () => {
    const first = makeToolRound(0, ["r0a", "r0b"]);
    const second = makeToolRound(1, ["r1"]);

    const flat = flattenRounds([first, second]);

    expect(flat).toStrictEqual([
      first.assistantMessage,
      first.toolMessages[0]?.message,
      first.toolMessages[1]?.message,
      second.assistantMessage,
      second.toolMessages[0]?.message,
    ]);
    expect(flat[0]).toBe(first.assistantMessage);
    expect(flat[4]).toBe(second.toolMessages[0]?.message);
  });
});
