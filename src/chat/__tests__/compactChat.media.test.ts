import { describe, expect, it } from "vitest";
import {
  EMPTY_COMPACTION_STATE,
  compactHistory,
  historyToMessages,
} from "~/chat/compactChat.js";
import type { StoredToolStep } from "~/db/schema.js";
import type { Compaction, HistoryMessage } from "~/types/Compaction.js";
import type { ParsedFilePart } from "~/types/MessageContent.js";
import {
  GIF_BYTES,
  JPEG_BYTES,
  makeImagePart,
  PNG_BYTES,
  WEBP_BYTES,
} from "~~/test/test-utils/media.js";
import { toolPairingViolations } from "~~/test/test-utils/tools.js";

function step(overrides: Partial<StoredToolStep> = {}): StoredToolStep {
  return {
    id: "call-1",
    name: "inspect",
    args: { path: "frame.png" },
    ok: true,
    durationMs: 12,
    callIndex: 0,
    callTotal: 1,
    result: "primary result",
    previewHidden: false,
    ...overrides,
  };
}

function compaction(
  overrides: Pick<Compaction, "keepRecentMessages" | "tokenThreshold"> &
    Partial<Pick<Compaction, "reserveTokens">>,
): Compaction {
  return { temperature: 0, maxTokens: 1_000, ...overrides };
}

describe("historyToMessages — StoredToolStep.parts replay", () => {
  it("always merges parsed text parts into role:tool even when includeToolImages is false", () => {
    const img = makeImagePart(PNG_BYTES, { detail: "low" });
    const parts: ParsedFilePart[] = [
      { type: "text", text: '<file name="spec.txt">\nhello\n</file>' },
      { type: "text", text: '<image mimeType="image/png" bytes="70" />' },
      img,
    ];

    const messages = historyToMessages({
      id: 10,
      role: "assistant",
      message: "done",
      trace: {
        reasoning: [],
        steps: [step({ parts })],
      },
    });

    expect(messages).toStrictEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "inspect", arguments: '{"path":"frame.png"}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call-1",
        content:
          'primary result\n\n<file name="spec.txt">\nhello\n</file>\n\n<image mimeType="image/png" bytes="70" />',
      },
      { role: "assistant", content: "done" },
    ]);
    expect(toolPairingViolations(messages)).toEqual([]);
  });

  it("batches tool images from multiple steps into one synthetic user message after all tool replies", () => {
    const png = makeImagePart(PNG_BYTES, { detail: "auto" });
    const jpg = makeImagePart(JPEG_BYTES, {
      mimeType: "image/jpeg",
      detail: "low",
    });

    const messages = historyToMessages(
      {
        id: 11,
        role: "assistant",
        message: "compared both",
        trace: {
          reasoning: [],
          steps: [
            step({
              id: "call-1",
              name: "snap_a",
              result: "",
              parts: [
                {
                  type: "text",
                  text: '<image mimeType="image/png" bytes="70" />',
                },
                png,
              ],
            }),
            step({
              id: "call-2",
              name: "snap_b",
              result: "second ok",
              parts: [
                {
                  type: "text",
                  text: '<image mimeType="image/jpeg" bytes="12" />',
                },
                jpg,
              ],
            }),
          ],
        },
      },
      { includeToolImages: true },
    );

    expect(messages).toStrictEqual([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "snap_a", arguments: '{"path":"frame.png"}' },
          },
          {
            id: "call-2",
            type: "function",
            function: { name: "snap_b", arguments: '{"path":"frame.png"}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call-1",
        content: '<image mimeType="image/png" bytes="70" />',
      },
      {
        role: "tool",
        tool_call_id: "call-2",
        content: 'second ok\n\n<image mimeType="image/jpeg" bytes="12" />',
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "[Tool image output from snap_a, snap_b. Inspect these images to continue your task:]",
          },
          png,
          jpg,
        ],
      },
      { role: "assistant", content: "compared both" },
    ]);
    expect(toolPairingViolations(messages)).toEqual([]);
  });

  it("applies maxToolImagesPerTurn and imageDetail overrides during replay", () => {
    const images = [
      makeImagePart(PNG_BYTES, { detail: "auto" }),
      makeImagePart(JPEG_BYTES, { mimeType: "image/jpeg", detail: "auto" }),
      makeImagePart(GIF_BYTES, { mimeType: "image/gif", detail: "auto" }),
      makeImagePart(WEBP_BYTES, { mimeType: "image/webp", detail: "auto" }),
    ];

    const messages = historyToMessages(
      {
        id: 12,
        role: "assistant",
        message: "done",
        trace: {
          reasoning: [],
          steps: [step({ name: "shots", result: "4 frames", parts: images })],
        },
      },
      {
        includeToolImages: true,
        maxToolImagesPerTurn: 2,
        imageDetail: "high",
      },
    );

    expect(messages[2]).toStrictEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: "[Tool image output from shots (2 additional image(s) omitted by the image cap). Inspect these images to continue your task:]",
        },
        {
          type: "image_url",
          image_url: { url: images[0].image_url.url, detail: "high" },
        },
        {
          type: "image_url",
          image_url: { url: images[1].image_url.url, detail: "high" },
        },
      ],
    });
  });

  it("emits no synthetic user message when maxToolImagesPerTurn is 0", () => {
    const messages = historyToMessages(
      {
        id: 13,
        role: "assistant",
        message: "done",
        trace: {
          reasoning: [],
          steps: [
            step({
              parts: [
                {
                  type: "text",
                  text: '<image mimeType="image/png" bytes="70" />',
                },
                makeImagePart(PNG_BYTES),
              ],
            }),
          ],
        },
      },
      { includeToolImages: true, maxToolImagesPerTurn: 0 },
    );

    expect(messages).toHaveLength(3);
    expect(messages.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
    ]);
  });
});

describe("compactHistory — tool step parts and replayOptions", () => {
  it("counts replayed tool images in the token estimate so vision turns compact on time", async () => {
    const highImage = makeImagePart(PNG_BYTES, { detail: "high" });
    const pending: HistoryMessage[] = [
      { id: 1, role: "user", message: "inspect" },
      {
        id: 2,
        role: "assistant",
        message: "seen",
        trace: {
          reasoning: [],
          steps: [
            step({
              result: "ok",
              parts: [
                {
                  type: "text",
                  text: '<image mimeType="image/png" bytes="70" />',
                },
                highImage,
              ],
            }),
          ],
        },
      },
      { id: 3, role: "user", message: "next" },
    ];

    let summaries = 0;
    const summarize = () => {
      summaries += 1;
      return Promise.resolve("folded");
    };

    // Without tool images, the tiny text history fits comfortably under 300 tokens.
    const textOnly = await compactHistory(
      pending,
      EMPTY_COMPACTION_STATE,
      compaction({ keepRecentMessages: 1, tokenThreshold: 300 }),
      summarize,
      undefined,
      { includeToolImages: false },
    );
    expect(textOnly.update.changed).toBe(false);
    expect(summaries).toBe(0);
    expect(textOnly.estimatedTokens).toBeLessThan(300);

    // With tool images enabled, one high-detail image (~765 tokens) pushes it over 300.
    const withVision = await compactHistory(
      pending,
      EMPTY_COMPACTION_STATE,
      compaction({ keepRecentMessages: 1, tokenThreshold: 300 }),
      summarize,
      undefined,
      { includeToolImages: true, imageDetail: "high" },
    );
    expect(withVision.update).toStrictEqual({
      summary: "folded",
      throughMessageId: 2,
      changed: true,
    });
    expect(summaries).toBe(1);
  });

  it("includes tool document/transcript text and image token notes in the summary prompt without leaking base64", async () => {
    const userImg = makeImagePart(PNG_BYTES, { detail: "high" });
    const toolImg = makeImagePart(JPEG_BYTES, {
      mimeType: "image/jpeg",
      detail: "low",
    });
    const pending: HistoryMessage[] = [
      {
        id: 1,
        role: "user",
        message: "check this",
        parts: [userImg],
      },
      {
        id: 2,
        role: "assistant",
        message: "verified",
        trace: {
          reasoning: [],
          steps: [
            step({
              result: "summary line",
              parts: [
                {
                  type: "text",
                  text: '<file name="invoice.pdf">\ntotal $42\n</file>',
                },
                {
                  type: "text",
                  text: '<video_transcript name="clip.wav">\nspoken fact\n</video_transcript>',
                },
                {
                  type: "text",
                  text: '<image mimeType="image/jpeg" bytes="12" />',
                },
                toolImg,
              ],
            }),
          ],
        },
      },
      { id: 3, role: "user", message: "follow up" },
    ];

    let prompt = "";
    await compactHistory(
      pending,
      EMPTY_COMPACTION_STATE,
      compaction({ keepRecentMessages: 1, tokenThreshold: 5 }),
      (value) => {
        prompt = value;
        return Promise.resolve("merged summary");
      },
    );

    expect(prompt).toContain(
      "[image attachment: detail=high, ~765 tokens; image content is not included in this text summary]",
    );
    expect(prompt).toContain('<file name="invoice.pdf">\ntotal $42\n</file>');
    expect(prompt).toContain(
      '<video_transcript name="clip.wav">\nspoken fact\n</video_transcript>',
    );
    expect(prompt).toContain('<image mimeType="image/jpeg" bytes="12" />');
    expect(prompt).toContain(
      "[image attachment: detail=low, ~71 tokens; image content is not included in this text summary]",
    );
    expect(prompt).not.toContain("data:image/png;base64");
    expect(prompt).not.toContain("data:image/jpeg;base64");
  });

  it("forwards replayOptions when expanding the uncompacted recent tail", async () => {
    const img = makeImagePart(PNG_BYTES, { detail: "auto" });
    const pending: HistoryMessage[] = [
      { id: 1, role: "user", message: "a".repeat(600) },
      {
        id: 2,
        role: "assistant",
        message: "recent reply",
        trace: {
          reasoning: [],
          steps: [
            step({
              name: "camera",
              result: "captured",
              parts: [
                {
                  type: "text",
                  text: '<image mimeType="image/png" bytes="70" />',
                },
                img,
              ],
            }),
          ],
        },
      },
    ];

    const outcome = await compactHistory(
      pending,
      EMPTY_COMPACTION_STATE,
      compaction({ keepRecentMessages: 1, tokenThreshold: 5 }),
      () => Promise.resolve("older summary"),
      undefined,
      { includeToolImages: true, imageDetail: "low" },
    );

    expect(outcome.messages).toStrictEqual([
      {
        role: "system",
        content: "[System Note: Earlier conversation summary: older summary]",
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "camera", arguments: '{"path":"frame.png"}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call-1",
        content: 'captured\n\n<image mimeType="image/png" bytes="70" />',
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "[Tool image output from camera. Inspect these images to continue your task:]",
          },
          {
            type: "image_url",
            image_url: { url: img.image_url.url, detail: "low" },
          },
        ],
      },
      { role: "assistant", content: "recent reply" },
    ]);
    expect(toolPairingViolations(outcome.messages)).toEqual([]);
  });
});
