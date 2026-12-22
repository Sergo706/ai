import { describe, expect, it } from "vitest";
import { textOfTokens } from "~~/test/test-utils/tools";
import { truncateTextByTokens } from "../truncateTextByTokens";

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function marker(
  omitted: number,
  limit: number,
  original: number,
  label?: string,
): string {
  const prefix = label === undefined ? "" : `${label} `;
  return `\n\n[... ${prefix}truncated ~${String(omitted)} tokens to fit ${String(limit)}-token limit (original ~${String(original)} tokens) ...]\n\n`;
}

describe("truncateTextByTokens — passthrough", () => {
  it("returns the input unchanged when it fits the budget", () => {
    expect(
      truncateTextByTokens("hello", 10, { charsPerToken: 1 }),
    ).toStrictEqual({
      text: "hello",
      truncated: false,
      originalTokens: 5,
      finalTokens: 5,
    });
  });

  it("treats a result exactly at the limit as fitting", () => {
    const text = textOfTokens(5, 1, "a");
    expect(truncateTextByTokens(text, 5, { charsPerToken: 1 })).toStrictEqual({
      text,
      truncated: false,
      originalTokens: 5,
      finalTokens: 5,
    });
  });

  it("uses the default chars-per-token ratio when omitted", () => {
    const text = "a".repeat(360);
    expect(truncateTextByTokens(text, 100)).toStrictEqual({
      text,
      truncated: false,
      originalTokens: 100,
      finalTokens: 100,
    });
  });
});

describe("truncateTextByTokens — head and tail split", () => {
  it("keeps 75% head and 25% tail with an exact labelled marker", () => {
    const text = textOfTokens(1_000, 1, "x");
    const result = truncateTextByTokens(text, 300, {
      charsPerToken: 1,
      label: "search",
    });

    expect(result).toStrictEqual({
      text: `${"x".repeat(157)}${marker(790, 300, 1_000, "search")}${"x".repeat(53)}`,
      truncated: true,
      originalTokens: 1_000,
      finalTokens: 299,
    });
  });

  it("preserves the opening and closing portions of the original text", () => {
    const text = `${"H".repeat(500)}${"T".repeat(500)}`;
    const result = truncateTextByTokens(text, 300, { charsPerToken: 1 });

    expect(result).toStrictEqual({
      text: `${"H".repeat(162)}${marker(783, 300, 1_000)}${"T".repeat(55)}`,
      truncated: true,
      originalTokens: 1_000,
      finalTokens: 299,
    });
  });

  it("clamps headRatio below 0.5", () => {
    const text = `${"H".repeat(500)}${"T".repeat(500)}`;
    const result = truncateTextByTokens(text, 300, {
      charsPerToken: 1,
      headRatio: 0.1,
    });
    expect(result.text).toBe(
      `${"H".repeat(108)}${marker(783, 300, 1_000)}${"T".repeat(109)}`,
    );
    expect(result.finalTokens).toBe(299);
  });

  it("clamps headRatio above 0.95", () => {
    const text = `${"H".repeat(500)}${"T".repeat(500)}`;
    const result = truncateTextByTokens(text, 300, {
      charsPerToken: 1,
      headRatio: 9,
    });
    expect(result.text).toBe(
      `${"H".repeat(206)}${marker(783, 300, 1_000)}${"T".repeat(11)}`,
    );
    expect(result.finalTokens).toBe(299);
  });

  it("snaps the head split back to a nearby newline", () => {
    // Head budget is 162 chars; the newline at 150 is within the 85% snap
    // threshold, so the head stops there instead of mid-line.
    const text = `${"a".repeat(150)}\n${"b".repeat(849)}`;
    const result = truncateTextByTokens(text, 300, { charsPerToken: 1 });

    expect(result).toStrictEqual({
      text: `${"a".repeat(150)}${marker(795, 300, 1_000)}${"b".repeat(55)}`,
      truncated: true,
      originalTokens: 1_000,
      finalTokens: 287,
    });
  });

  it("snaps the tail split forward to a nearby newline", () => {
    // The tail starts at index 945; a newline at index 946 lies inside the
    // first 15% of the tail budget, so the tail begins on the next line.
    const text = `${"a".repeat(946)}\n${"b".repeat(53)}`;
    const result = truncateTextByTokens(text, 300, { charsPerToken: 1 });

    expect(result).toStrictEqual({
      text: `${"a".repeat(162)}${marker(785, 300, 1_000)}${"b".repeat(53)}`,
      truncated: true,
      originalTokens: 1_000,
      finalTokens: 297,
    });
  });
});

describe("truncateTextByTokens — small budgets and safety", () => {
  it("falls back to a hard head cut when the marker leaves <= 16 tokens", () => {
    const text = textOfTokens(100, 1, "x");
    const result = truncateTextByTokens(text, 50, {
      charsPerToken: 1,
      label: "search",
    });

    expect(result).toStrictEqual({
      text: "x".repeat(50),
      truncated: true,
      originalTokens: 100,
      finalTokens: 50,
    });
  });

  it("keeps at least one character for a zero token limit", () => {
    expect(truncateTextByTokens("abc", 0, { charsPerToken: 1 })).toStrictEqual({
      text: "a",
      truncated: true,
      originalTokens: 3,
      finalTokens: 1,
    });
  });

  it("never splits a surrogate pair at either boundary", () => {
    const text = "😀".repeat(500);
    const result = truncateTextByTokens(text, 300, { charsPerToken: 1 });

    expect(result.truncated).toBe(true);
    expect(hasLoneSurrogate(result.text)).toBe(false);
    expect(result.text.startsWith("😀")).toBe(true);
    expect(result.text.endsWith("😀")).toBe(true);
    expect(result.finalTokens).toBeLessThanOrEqual(300);
  });

  it.each([20, 50, 64, 100, 300, 1_000])(
    "keeps the final estimate within maxTokens=%s",
    (maxTokens) => {
      const result = truncateTextByTokens(
        textOfTokens(5_000, 1, "x"),
        maxTokens,
        {
          charsPerToken: 1,
        },
      );
      expect(result.truncated).toBe(true);
      expect(result.finalTokens).toBeLessThanOrEqual(maxTokens);
    },
  );
});
