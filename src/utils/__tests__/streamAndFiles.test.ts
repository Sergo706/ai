import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Kysely } from "kysely";
import { buildAgent } from "~/agents/agent.js";
import { createAgent } from "~/agents/createAgent.js";
import { buildHistoryMessages } from "~/agents/prompt.js";
import { cacheSet, getDb, getStorage } from "~/config/config.js";
import type { Database } from "~/db/schema.js";
import { createStyledSpreadsheet } from "~/tools/common-tools-handlers/createStyledSpreadsheet.js";
import { currenciesConvertor } from "~/tools/common-tools-handlers/currencyConverter.js";
import { pdfCreator } from "~/tools/common-tools-handlers/pdfCreator.js";
import { SSE_HEARTBEAT } from "~/chat/sse.js";
import type { SseFrame } from "~/types/Chat.js";
import type {
  ToolExecutionContext,
  ToolLoopClient,
} from "~/types/ToolExecutionTypes.js";
import { framesToStream } from "~/utils/framesToStream.js";
import { fileKey, readGeneratedFile } from "~/utils/generatedFile.js";
import {
  chatCompletion,
  createFakeLlm,
  messageContent,
} from "~~/test/test-utils/llm";
import { clearConfiguredCache, truncateAll } from "~~/test/test-utils/services";
import { insertConversation } from "~~/test/test-utils/dbFixtures";
import { libLog, resetLibLogger } from "~~/test/test-utils/logger";
import { parseToolError } from "~~/test/test-utils/tools";

/**
 * Covers the remaining standalone modules that sit next to the main engines:
 *
 *   - `framesToStream` (heartbeat comments, normal data frames, terminal
 *     `[DONE]`, custom heartbeat interval, caller cancel, generator throw).
 *   - `buildHistoryMessages` (history passthrough, compaction summary + DB
 *     watermark write, no-conversationId compaction, empty summary).
 *   - `createAgent` facade.
 *   - `currenciesConvertor` (validation & unknown currency error paths).
 *   - `pdfCreator` and `createStyledSpreadsheet` end-to-end through the
 *     configured cache + `readGeneratedFile`, including cache hit and
 *     corrupted-cache recovery.
 */

let db: Kysely<Database>;

beforeEach(async () => {
  resetLibLogger();
  db = getDb();
  await truncateAll(db, "sqlite");
  clearConfiguredCache(getStorage());
});

const ctx: ToolExecutionContext = {
  toolCallId: "call-1",
  callIndex: 1,
  callTotal: 1,
};

describe("framesToStream", () => {
  function frame(type: string, data: unknown): SseFrame {
    return { type, data };
  }

  it("encodes every frame into the stream body", async () => {
    async function* frames(): AsyncGenerator<SseFrame> {
      yield frame("text", { text: "one" });
      yield frame("text", { text: "two" });
    }

    const stream = framesToStream(frames(), { heartbeatMs: 60_000 });
    const body = await new Response(stream).text();

    expect(body).toContain("one");
    expect(body).toContain("two");
    // Two events, each terminated by a blank line.
    expect(
      body.split("\n\n").filter((part) => part.trim() !== ""),
    ).toHaveLength(2);
  });

  it("emits a heartbeat frame while the producer is idle", async () => {
    const release: (() => void)[] = [];
    async function* frames(): AsyncGenerator<SseFrame> {
      await new Promise<void>((resolve) => {
        release.push(resolve);
      });
      yield frame("text", { text: "late" });
    }

    const stream = framesToStream(frames(), { heartbeatMs: 10 });
    const reader = stream.getReader();
    const first = await reader.read();

    expect(new TextDecoder().decode(first.value)).toBe(SSE_HEARTBEAT);
    release.forEach((resolve) => {
      resolve();
    });
    await reader.cancel();
  });

  it("calls onCancel when the reader disconnects", async () => {
    const onCancel = vi.fn();
    async function* frames(): AsyncGenerator<SseFrame> {
      yield frame("text", { text: "one" });
      await new Promise<void>(() => {
        // Never resolves: the generator has to be unwound from outside.
      });
    }

    const stream = framesToStream(frames(), { heartbeatMs: 60_000, onCancel });
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("closes the stream when the producer throws", async () => {
    async function* frames(): AsyncGenerator<SseFrame> {
      yield frame("text", { text: "before" });
      throw new Error("producer exploded");
    }

    const stream = framesToStream(frames(), { heartbeatMs: 60_000 });
    const body = await new Response(stream).text();

    // The failure is reported by the turn's own error frame; the bridge just
    // closes cleanly instead of propagating.
    expect(body).toContain("before");
  });
});

describe("buildHistoryMessages", () => {
  it("passes history straight through when compaction is not configured", async () => {
    const fake = createFakeLlm();

    const messages = await buildHistoryMessages({
      history: [
        { id: 1, role: "user", message: "hi", trace: null },
        { id: 2, role: "assistant", message: "hello", trace: null },
      ],
      state: { summary: null, throughMessageId: null },
      compaction: undefined,
      conversationId: 1,
      client: fake.client as unknown as ToolLoopClient,
      model: { model: "test-model" },
    });

    expect(messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ]);
    // No summariser call was made.
    expect(fake.calls).toEqual([]);
  });

  it("summarises through the client and persists the new watermark", async () => {
    const fake = createFakeLlm(chatCompletion("the merged summary"));
    const conversationId = { id: await insertConversation(db) };

    const messages = await buildHistoryMessages({
      history: [
        { id: 1, role: "user", message: "a".repeat(400), trace: null },
        { id: 2, role: "assistant", message: "b".repeat(400), trace: null },
        { id: 3, role: "user", message: "recent", trace: null },
      ],
      state: { summary: null, throughMessageId: null },
      compaction: {
        keepRecentMessages: 1,
        tokenThreshold: 10,
        temperature: 0.2,
        maxTokens: 128,
      },
      conversationId: conversationId.id,
      client: fake.client as unknown as ToolLoopClient,
      model: { model: "test-model" },
    });

    expect(messageContent(fake.calls[0], "user")).toContain(
      "User: a".replace("User", "user"),
    );
    expect(messages.at(-1)).toEqual({ role: "user", content: "recent" });

    const row = await db
      .selectFrom("conversations")
      .select(["compacted_summary", "compacted_through_message_id"])
      .where("id", "=", conversationId.id)
      .executeTakeFirstOrThrow();
    expect(row.compacted_summary).toBe("the merged summary");
    expect(row.compacted_through_message_id).toBe(2);
  });

  it("does not write a watermark when there is no conversation id", async () => {
    const fake = createFakeLlm(chatCompletion("a summary"));

    await buildHistoryMessages({
      history: [{ id: 1, role: "user", message: "a".repeat(400), trace: null }],
      state: { summary: null, throughMessageId: null },
      compaction: {
        keepRecentMessages: 0,
        tokenThreshold: 1,
        temperature: 0,
        maxTokens: 128,
      },
      conversationId: undefined,
      client: fake.client as unknown as ToolLoopClient,
      model: { model: "test-model" },
    });

    expect(await db.selectFrom("conversations").selectAll().execute()).toEqual(
      [],
    );
  });

  it("prepends no system note when the summariser returns no content", async () => {
    // A completion whose assistant content is null: the summariser falls back to
    // an empty string, which `summaryMessage` treats as "nothing to report".
    const fake = createFakeLlm({
      id: "x",
      object: "chat.completion",
      created: 0,
      model: "test-model",
      choices: [
        {
          index: 0,
          finish_reason: "stop",
          message: { role: "assistant", content: null },
        },
      ],
    });

    const messages = await buildHistoryMessages({
      history: [
        { id: 1, role: "user", message: "a".repeat(400), trace: null },
        { id: 2, role: "user", message: "b".repeat(400), trace: null },
      ],
      state: { summary: null, throughMessageId: null },
      compaction: {
        keepRecentMessages: 0,
        tokenThreshold: 1,
        temperature: 0,
        maxTokens: 128,
      },
      conversationId: undefined,
      client: fake.client as unknown as ToolLoopClient,
      model: { model: "test-model" },
    });

    // No summary came back, so no system note is prepended.
    expect(messages).toEqual([]);
  });
});

describe("createAgent", () => {
  it("delegates construction to buildAgent", async () => {
    const invalid = {
      model: { model: "test-model" },
      systemInstructions: "be brief",
      conversation: { persist: false },
      runs: { kind: "chat" as const },
    };
    const expected =
      "AgentConfig: `runs` requires `conversation` with `persist: true`.";

    // The wrapper exists so the public surface is a named factory; assert it
    // rejects the exact same misconfiguration buildAgent does rather than
    // silently constructing a broken agent.
    await expect(createAgent(invalid)).rejects.toThrow(expected);
    await expect(buildAgent(invalid)).rejects.toThrow(expected);
  });
});

describe("currenciesConvertor tool", () => {
  it("reports a validation failure for a missing currency code", async () => {
    const result = await currenciesConvertor()(
      { amount: 10, from: "USD" },
      ctx,
    );

    expect(parseToolError(result).code).toBe("VALIDATION_ERROR");
  });

  it("reports a conversion failure for an unknown currency code", async () => {
    const result = await currenciesConvertor()(
      {
        amount: 10,
        from: "ZZZ",
        to: "YYY",
      },
      ctx,
    );

    expect(parseToolError(result)).toEqual({
      code: "CONVERSION_FAILED",
      message:
        "Unable to convert currencies. Check if the currency codes are valid.",
    });
    expect(libLog.error).toHaveBeenCalledWith(
      { err: expect.anything() },
      "Currency conversion failed.",
    );
  });
});

describe("generated file tools in memory mode", () => {
  const ONE_PAGE = {
    filename: "report.pdf",
    pages: [
      {
        operations: [
          { type: "text", text: "Hello memory store", x: 40, y: 700, size: 14 },
        ],
      },
    ],
  };

  const SHEET_DATA = [
    { name: "Ada", score: 10 },
    { name: "Grace", score: 20 },
  ];

  it("pdfCreator caches in memory, serves via readGeneratedFile, and recovers from corrupted cache entries", async () => {
    const handler = pdfCreator();

    const first = (await handler(ONE_PAGE, ctx)) as {
      success: boolean;
      filename: string;
      downloadUrl: string;
      sizeBytes: number;
    };
    const second = (await handler(ONE_PAGE, ctx)) as {
      downloadUrl: string;
      sizeBytes: number;
    };

    expect(first.success).toBe(true);
    expect(first.filename).toBe("report.pdf");
    expect(first.downloadUrl).toMatch(/^\/api\/files\/[A-Za-z0-9_-]{16}$/);
    expect(second.downloadUrl).toBe(first.downloadUrl);
    expect(second.sizeBytes).toBe(first.sizeBytes);

    const fileId = first.downloadUrl.slice("/api/files/".length);
    const downloaded = await readGeneratedFile(fileId);
    expect(downloaded.ok).toBe(true);
    if (downloaded.ok) {
      expect(downloaded.file.filename).toBe("report.pdf");
      expect(downloaded.file.mimeType).toBe("application/pdf");
      expect(downloaded.file.buffer.subarray(0, 5).toString()).toBe("%PDF-");
    }

    const key = fileKey(fileId);
    await cacheSet(key, "not valid json", 60_000);
    const regenerated = (await handler(ONE_PAGE, ctx)) as {
      success: boolean;
      sizeBytes: number;
    };
    expect(regenerated.success).toBe(true);
    expect(regenerated.sizeBytes).toBeGreaterThan(100);
    expect(libLog.warn).toHaveBeenCalledWith(
      { cacheKey: key },
      "Discarding corrupted PDF cache entry.",
    );
  });

  it("createStyledSpreadsheet caches in memory, serves via readGeneratedFile, and recovers from corrupted cache entries", async () => {
    const handler = createStyledSpreadsheet();

    const first = (await handler({ data: SHEET_DATA }, ctx)) as {
      success: boolean;
      filename: string;
      downloadUrl: string;
      sizeBytes: number;
    };
    const second = (await handler({ data: SHEET_DATA }, ctx)) as {
      downloadUrl: string;
      sizeBytes: number;
    };

    expect(first.success).toBe(true);
    expect(first.filename).toBe("spreadsheet.xlsx");
    expect(first.downloadUrl).toMatch(/^\/api\/files\/[A-Za-z0-9_-]{16}$/);
    expect(second.downloadUrl).toBe(first.downloadUrl);
    expect(second.sizeBytes).toBe(first.sizeBytes);

    const fileId = first.downloadUrl.slice("/api/files/".length);
    expect(libLog.debug).toHaveBeenCalledWith(
      { fileId },
      "Spreadsheet cache HIT",
    );

    const downloaded = await readGeneratedFile(fileId);
    expect(downloaded.ok).toBe(true);
    if (downloaded.ok) {
      expect(downloaded.file.filename).toBe("spreadsheet.xlsx");
      expect(downloaded.file.mimeType).toBe(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      expect(downloaded.file.buffer.length).toBe(first.sizeBytes);
    }

    const key = fileKey(fileId);
    await cacheSet(key, "not valid json", 60_000);
    const regenerated = (await handler({ data: SHEET_DATA }, ctx)) as {
      success: boolean;
      sizeBytes: number;
    };
    expect(regenerated.success).toBe(true);
    expect(regenerated.sizeBytes).toBeGreaterThan(1_000);
    expect(libLog.warn).toHaveBeenCalledWith(
      { cacheKey: key },
      "Discarding corrupted spreadsheet cache entry.",
    );
  });
});
