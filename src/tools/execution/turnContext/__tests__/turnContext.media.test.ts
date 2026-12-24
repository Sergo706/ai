import type { ChatCompletionMessageParam } from "openai/resources";
import { describe, expect, it } from "vitest";
import { buildToolMediaMessage } from "~/chat/media/buildToolMediaMessage";
import { estimateMessagesTokens } from "~/utils/messageTokens";
import {
  JPEG_BYTES,
  makeImagePart,
  makeToolMediaImage,
  PNG_BYTES,
} from "~~/test/test-utils/media";
import {
  makeBaseMessages,
  makeLoopContext,
  makeSummarizer,
  makeToolRound,
  makeTurnInput,
  textOfTokens,
  toolPairingViolations,
} from "~~/test/test-utils/tools";
import { buildSummaryPrompt } from "../buildSummaryPrompt";
import { pruneRound } from "../pruneRound";
import { trimBaseMessagesToBudget } from "../trimBaseMessagesToBudget";
import { truncateKeptRoundResults } from "../truncateKeptRoundResults";
import { prepareTurnMessages } from "../turnContext";
import { flattenRounds } from "../utils";

function mediaMessageFor(round: number, detail: "low" | "high" = "high") {
  const msg = buildToolMediaMessage(
    [
      makeToolMediaImage(
        "camera",
        `call_${String(round)}_0`,
        makeImagePart(PNG_BYTES, { detail }),
      ),
    ],
    { round },
  );
  if (msg === undefined) throw new Error("Expected media message");
  return msg;
}

describe("turnContext — mediaMessage handling", () => {
  it("flattenRounds emits mediaMessage right after its round toolMessages", () => {
    const media0 = mediaMessageFor(1, "low");
    const r0 = makeToolRound(
      0,
      ['ok\n\n<image mimeType="image/png" bytes="70" />'],
      {
        name: "camera",
        mediaMessage: media0,
      },
    );
    const r1 = makeToolRound(1, ["plain"]);

    expect(flattenRounds([r0, r1])).toStrictEqual([
      r0.assistantMessage,
      r0.toolMessages[0].message,
      media0,
      r1.assistantMessage,
      r1.toolMessages[0].message,
    ]);
  });

  it("pruneRound drops mediaMessage while keeping small image marker text in toolMessages", () => {
    const media0 = mediaMessageFor(1, "high");
    const r0 = makeToolRound(
      0,
      ['<image mimeType="image/png" bytes="70" />', textOfTokens(300)],
      { name: "camera", mediaMessage: media0 },
    );

    const pruned = pruneRound(r0, 1);

    expect(pruned).toStrictEqual([
      r0.assistantMessage,
      r0.toolMessages[0].message,
      {
        role: "tool",
        tool_call_id: "call_0_1",
        content:
          '[Mid-turn context guard: output of "camera" from round 1 (~300 tokens) omitted to stay within the context budget. Re-run the tool if you need exact details.]',
      },
    ]);
    expect(JSON.stringify(pruned)).not.toContain("data:image/png");
  });

  it("truncateKeptRoundResults preserves mediaMessage while shrinking oversized text tool outputs", () => {
    const media0 = mediaMessageFor(1, "low");
    const r0 = makeToolRound(0, [textOfTokens(1_000, 1, "b")], {
      name: "camera",
      mediaMessage: media0,
    });

    const out = truncateKeptRoundResults([r0], 500, 1);

    expect(out.truncatedCount).toBe(1);
    expect(out.messages).toHaveLength(3);
    expect(out.messages[2]).toBe(media0);
    expect(toolPairingViolations(out.messages)).toEqual([]);
  });

  it("buildSummaryPrompt includes image markers from toolMessages and excludes base64 from mediaMessage", () => {
    const media0 = mediaMessageFor(1, "high");
    const r0 = makeToolRound(
      0,
      ['captured\n\n<image mimeType="image/png" bytes="70" />'],
      { name: "camera", mediaMessage: media0 },
    );

    const prompt = buildSummaryPrompt(null, [r0], 2_000, 1);

    expect(prompt).toContain('<image mimeType="image/png" bytes="70" />');
    expect(prompt).not.toContain("data:image/png");
  });

  it("prepareTurnMessages counts image tokens in mediaMessage and sheds mediaMessage when folding rounds", async () => {
    const media0 = mediaMessageFor(1, "high");
    const media1 = buildToolMediaMessage(
      [
        makeToolMediaImage(
          "camera",
          "call_1_0",
          makeImagePart(JPEG_BYTES, { mimeType: "image/jpeg", detail: "high" }),
        ),
      ],
      { round: 2 },
    );
    const rounds = [
      makeToolRound(0, ['<image mimeType="image/png" bytes="70" />'], {
        name: "camera",
        mediaMessage: media0,
      }),
      makeToolRound(1, ['<image mimeType="image/jpeg" bytes="12" />'], {
        name: "camera",
        mediaMessage: media1,
      }),
    ];

    const verbatim = [...makeBaseMessages(), ...flattenRounds(rounds)];
    const fullTokens = estimateMessagesTokens(verbatim, undefined, 1);
    const withOneKept = [
      ...makeBaseMessages(),
      ...pruneRound(rounds[0], 1),
      ...flattenRounds([rounds[1]]),
    ];
    const oneKeptTokens = estimateMessagesTokens(withOneKept, undefined, 1);
    expect(fullTokens).toBeGreaterThan(oneKeptTokens);

    const prepared = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        context: makeLoopContext({
          contextWindow: oneKeptTokens,
          keepRecentRounds: 1,
        }),
      }),
    );

    expect(prepared.messages).toStrictEqual(withOneKept);
    expect(prepared.compactionInfo?.prunedRounds).toBe(1);
    expect(toolPairingViolations(prepared.messages)).toEqual([]);

    // Tighter budget than even one high-detail image forces folding all rounds (render(0)), shedding media1 too.
    const allPruned = [
      ...makeBaseMessages(),
      ...pruneRound(rounds[0], 1),
      ...pruneRound(rounds[1], 1),
    ];
    const allPrunedTokens = estimateMessagesTokens(allPruned, undefined, 1);
    const folded = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        context: makeLoopContext({
          contextWindow: allPrunedTokens,
          keepRecentRounds: 1,
        }),
      }),
    );
    expect(folded.messages).toStrictEqual(allPruned);
    expect(JSON.stringify(folded.messages)).not.toContain("data:image/");
  });

  it("prepareTurnMessages summarizes rounds with mediaMessage without leaking base64 to the summarizer", async () => {
    const media0 = mediaMessageFor(1, "high");
    const rounds = [
      makeToolRound(0, ['seen\n\n<image mimeType="image/png" bytes="70" />'], {
        name: "camera",
        mediaMessage: media0,
      }),
      makeToolRound(1, ["recent text"]),
    ];
    const { summarize, calls } = makeSummarizer("frame was checked");

    const prepared = await prepareTurnMessages(
      makeTurnInput({
        rounds,
        summarize,
        context: makeLoopContext({
          contextWindow: 500,
          keepRecentRounds: 1,
          summarize: true,
        }),
      }),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].prompt).toContain(
      '<image mimeType="image/png" bytes="70" />',
    );
    expect(calls[0].prompt).not.toContain("data:image/png");
    expect(prepared.summaryState).toStrictEqual({
      throughRound: 0,
      text: "frame was checked",
    });
    expect(toolPairingViolations(prepared.messages)).toEqual([]);
  });
});

describe("trimBaseMessagesToBudget — synthetic tool media message", () => {
  it("atomically drops an assistant tool-call group together with its synthetic tool-media user message", () => {
    const media = mediaMessageFor(1, "high");
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: "sys" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "camera", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "c1",
        content: '<image mimeType="image/png" bytes="70" />',
      },
      media,
      { role: "assistant", content: "I checked the image." },
      { role: "user", content: "next question" },
    ];

    const keptTail = [base[0], base[4], base[5]];
    const budget = estimateMessagesTokens(keptTail, undefined, 1);

    const out = trimBaseMessagesToBudget(base, budget, 1);

    expect(out).toStrictEqual({
      messages: keptTail,
      dropped: 3,
      truncated: false,
    });
    expect(toolPairingViolations(out.messages)).toEqual([]);
  });

  it("does not drop a regular user message that follows a tool group", () => {
    const base: ChatCompletionMessageParam[] = [
      { role: "system", content: "sys" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "search", arguments: textOfTokens(200) },
          },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "r1" },
      { role: "user", content: "ordinary follow-up" },
      { role: "user", content: "latest" },
    ];

    const kept = [base[0], base[3], base[4]];
    const budget = estimateMessagesTokens(kept, undefined, 1);

    const out = trimBaseMessagesToBudget(base, budget, 1);

    expect(out).toStrictEqual({
      messages: kept,
      dropped: 2,
      truncated: false,
    });
  });

  it("never drops the final message even if it is a synthetic tool-media message", () => {
    const media = mediaMessageFor(1, "low");
    const base: ChatCompletionMessageParam[] = [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "camera", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "ok" },
      media,
    ];

    const out = trimBaseMessagesToBudget(base, 1, 1);

    expect(out.dropped).toBe(2);
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0].role).toBe("user");
  });
});
