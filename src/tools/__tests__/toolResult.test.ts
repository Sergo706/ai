import { describe, expect, it } from "vitest";
import { makeImagePart, PNG_BYTES } from "~~/test/test-utils/media";
import { isToolMediaOutput, toolResult } from "../toolResult";

describe("toolResult and isToolMediaOutput", () => {
  it("brands a result carrying content, files, and parts", () => {
    const imagePart = makeImagePart(PNG_BYTES, { detail: "low" });
    const files = [{ type: "image" as const, source: PNG_BYTES }];
    const parts = [imagePart];

    const out = toolResult({ ok: true }, { files, parts });

    expect(isToolMediaOutput(out)).toBe(true);
    expect(out.content).toStrictEqual({ ok: true });
    expect(out.files).toBe(files);
    expect(out.parts).toBe(parts);
    expect(Object.keys(out)).toEqual(["content", "files", "parts"]);
  });

  it("omits files and parts keys when not supplied", () => {
    const out = toolResult("plain");

    expect(isToolMediaOutput(out)).toBe(true);
    expect(out.content).toBe("plain");
    expect("files" in out).toBe(false);
    expect("parts" in out).toBe(false);
    expect(Object.keys(out)).toEqual(["content"]);
  });

  it("uses the global Symbol.for brand so JSON serialization strips the brand", () => {
    const out = toolResult("text", {
      parts: [{ type: "text", text: "<file>body</file>" }],
    });
    const roundTripped = JSON.parse(JSON.stringify(out)) as unknown;

    expect(isToolMediaOutput(roundTripped)).toBe(false);
    expect(roundTripped).toStrictEqual({
      content: "text",
      parts: [{ type: "text", text: "<file>body</file>" }],
    });
  });

  it.each([
    null,
    undefined,
    "string",
    42,
    true,
    [],
    { content: "spoofed", parts: [] },
    { [Symbol.for("@riavzon/ai.toolResult")]: false, content: "nope" },
  ])("rejects non-branded value %j", (value) => {
    expect(isToolMediaOutput(value)).toBe(false);
  });
});
