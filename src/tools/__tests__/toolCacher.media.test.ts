import { beforeEach, describe, expect, it } from "vitest";
import { getStorage } from "~/config/config";
import type { ToolExecutionContext } from "~/types/ToolExecutionTypes";
import { clearConfiguredCache } from "~~/test/test-utils/cache";
import { makeImagePart, PNG_BYTES } from "~~/test/test-utils/media";
import { withToolCache } from "../execution/toolCacher";
import { isToolMediaOutput, toolResult } from "../toolResult";

const context: ToolExecutionContext = {
  toolCallId: "call-1",
  callIndex: 1,
  callTotal: 1,
};

beforeEach(() => {
  clearConfiguredCache(getStorage());
});

describe("withToolCache — ToolMediaOutput exclusion", () => {
  it("never caches a ToolMediaOutput carrying raw files", async () => {
    let calls = 0;
    const cached = withToolCache("capture", async () => {
      calls += 1;
      return toolResult(`frame-${String(calls)}`, {
        files: [{ type: "image", source: PNG_BYTES }],
      });
    });

    const first = await cached({ id: 1 }, context);
    const second = await cached({ id: 1 }, context);

    expect(calls).toBe(2);
    expect(isToolMediaOutput(first)).toBe(true);
    expect(isToolMediaOutput(second)).toBe(true);
    expect((first as { content: unknown }).content).toBe("frame-1");
    expect((second as { content: unknown }).content).toBe("frame-2");
  });

  it("never caches a ToolMediaOutput carrying pre-parsed parts", async () => {
    let calls = 0;
    const part = makeImagePart(PNG_BYTES, { detail: "low" });
    const cached = withToolCache("mcp_snap", async () => {
      calls += 1;
      return toolResult(`snap-${String(calls)}`, {
        parts: [
          { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
          part,
        ],
      });
    });

    const first = await cached({ url: "https://example.com" }, context);
    const second = await cached({ url: "https://example.com" }, context);

    expect(calls).toBe(2);
    expect(isToolMediaOutput(first)).toBe(true);
    expect(isToolMediaOutput(second)).toBe(true);
    expect((first as { content: unknown }).content).toBe("snap-1");
    expect((second as { content: unknown }).content).toBe("snap-2");
  });

  it("never caches an empty ToolMediaOutput envelope", async () => {
    let calls = 0;
    const cached = withToolCache("empty_media", async () => {
      calls += 1;
      return toolResult(`plain-${String(calls)}`);
    });

    await cached({}, context);
    const second = await cached({}, context);

    expect(calls).toBe(2);
    expect((second as { content: unknown }).content).toBe("plain-2");
  });

  it("still caches an unbranded plain object that merely has content and parts keys", async () => {
    let calls = 0;
    const cached = withToolCache("plain_obj", async () => {
      calls += 1;
      return {
        content: `v${String(calls)}`,
        parts: [{ type: "text", text: "note" }],
      };
    });

    const first = await cached({ k: "a" }, context);
    const second = await cached({ k: "a" }, context);

    expect(calls).toBe(1);
    expect(first).toStrictEqual({
      content: "v1",
      parts: [{ type: "text", text: "note" }],
    });
    expect(second).toStrictEqual(first);
  });

  it("caches a subsequent plain string after an earlier uncached ToolMediaOutput for the same args", async () => {
    let calls = 0;
    const cached = withToolCache("mixed", async () => {
      calls += 1;
      if (calls === 1) {
        return toolResult("media-turn", {
          parts: [{ type: "text", text: "<file>doc</file>" }],
        });
      }
      return `plain-${String(calls)}`;
    });

    const first = await cached({ q: "x" }, context);
    const second = await cached({ q: "x" }, context);
    const third = await cached({ q: "x" }, context);

    expect(calls).toBe(2);
    expect(isToolMediaOutput(first)).toBe(true);
    expect(second).toBe("plain-2");
    expect(third).toBe("plain-2");
  });
});
