import OpenAI from "openai";
import { vi } from "vitest";

/** One SSE delta frame in the shape the loop reads. */
export function delta(
  content: string,
  finish: string | null = null,
  extra: Record<string, unknown> = {},
): unknown {
  return {
    choices: [
      { index: 0, delta: { content, ...extra }, finish_reason: finish },
    ],
  };
}

/** A streamed tool-call delta for choice 0. */
export function toolCallDelta(
  index: number,
  id: string,
  name: string,
  args: string,
  finish: string | null = null,
): unknown {
  return {
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index,
              id,
              type: "function",
              function: { name, arguments: args },
            },
          ],
        },
        finish_reason: finish,
      },
    ],
  };
}

/**
 * The trailing usage frame providers send when
 * `stream_options.include_usage` is set: no choices, only token counts.
 */
export function usageFrame(
  promptTokens: number,
  completionTokens = 0,
): unknown {
  return {
    choices: [],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

/** A non-streamed chat completion carrying `content`. */
export function completionOf(content: string | null, model = "test-model") {
  return {
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model,
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        logprobs: null,
        message: { role: "assistant", content, refusal: null },
      },
    ],
  };
}

export interface RoutedFakeOptions {
  /** Frames for each streamed request, consumed in order; the last repeats. */
  streams: readonly (readonly unknown[])[];
  /** Responses for each `stream: false` request, consumed in order; the last repeats. */
  completions?: readonly unknown[];
}

/**
 * A client that streams for `stream: true` requests and resolves completion
 * objects for `stream: false` ones, like a real provider.
 *
 * Code paths that mix a streamed tool loop with a side completion (e.g. a
 * mid-turn summary) need both shapes from the same client.
 */
export function routedFake(options: RoutedFakeOptions) {
  const streamed: Record<string, unknown>[] = [];
  const completed: Record<string, unknown>[] = [];
  let streamIndex = 0;
  let completionIndex = 0;

  const create = vi.fn((body: Record<string, unknown>) => {
    if (body.stream === false) {
      completed.push(body);
      const list = options.completions ?? [];
      const next = list[Math.min(completionIndex, list.length - 1)];
      completionIndex += 1;
      return Promise.resolve(next);
    }
    streamed.push(body);
    const frames =
      options.streams[Math.min(streamIndex, options.streams.length - 1)] ?? [];
    streamIndex += 1;
    async function* generate(): AsyncGenerator {
      for (const frame of frames) yield frame;
    }
    return Promise.resolve(generate());
  });

  return {
    client: { chat: { completions: { create } } },
    create,
    /** Bodies of streamed requests, in order. */
    streamed,
    /** Bodies of non-streamed requests, in order. */
    completed,
  };
}

/** A delta carrying only a finish marker, for a stream that emits no text. */
export function finishOnly(finish = "stop"): unknown {
  return { choices: [{ index: 0, delta: {}, finish_reason: finish }] };
}

export interface StreamFake {
  client: { chat: { completions: { create: ReturnType<typeof vi.fn> } } };
  /** Every request body the loop sent, in order. */
  calls: Record<string, unknown>[];
}

export interface StreamFakeOptions {
  /** Thrown after the queued frames are consumed. */
  throwAfter?: Error;
  /** Thrown instead of returning a stream. */
  failImmediately?: Error;
  /**
   * Chooses the frames for a given request body, overriding `frames`.
   *
   * Multi-turn suites need the second turn to answer differently from the
   * first; keying off the request body is how a real provider behaves and keeps
   * the assertions honest about what was actually replayed.
   */
  respond?: (body: Record<string, unknown>) => readonly unknown[];
}

/**
 * A client whose `create` resolves to an async iterable of `frames`.
 *
 * By default every call replays the same frames. Note that the loop makes a
 * second, synthesised call when no tools are advertised, so the frames appear
 * twice unless the suite accounts for both requests — or supplies `respond`.
 */
export function streamFake(
  frames: readonly unknown[],
  options: StreamFakeOptions = {},
): StreamFake {
  const calls: Record<string, unknown>[] = [];

  const create = vi.fn((body: Record<string, unknown>) => {
    calls.push(body);
    if (options.failImmediately) {
      return Promise.reject(options.failImmediately);
    }
    const selected =
      options.respond === undefined ? frames : options.respond(body);
    async function* generate(): AsyncGenerator {
      for (const frame of selected) yield frame;
      if (options.throwAfter) throw options.throwAfter;
    }
    return Promise.resolve(generate());
  });

  return { client: { chat: { completions: { create } } }, calls };
}

/**
 * A client that **resolves** completion objects instead of streaming.
 *
 * `streamFake` always returns an async iterable because that is what the
 * streaming path consumes, so it cannot serve a `stream: false` caller: the
 * loop reads `completion.choices`, which an iterable does not have. A
 * non-streamed turn — `agent.json({ validate: true })`, or any
 * `completeFinalAnswer` request — needs this shape instead.
 *
 * Responses are consumed in order and the last one repeats, matching
 * `createFakeLlm`.
 */
export function completionFake(...responses: unknown[]): StreamFake {
  const calls: Record<string, unknown>[] = [];

  const create = vi.fn((body: Record<string, unknown>) => {
    calls.push(body);
    const next = responses.length > 1 ? responses.shift() : responses[0];
    return Promise.resolve(next);
  });

  return { client: { chat: { completions: { create } } }, calls };
}

/**
 * Replaces the configured provider client's `chat.completions.create` with the
 * fake's.
 *
 * `src/config/config.ts` memoises the client it was given and the schema
 * validates it with `z.instanceof(OpenAI)`, so a plain object cannot be
 * injected. Swapping the transport on a real instance keeps every caller on the
 * ordinary `aiClients()` path — no module mocking, no re-plumbing.
 */
export function installStreamFake(
  client: OpenAI,
  fake: { client: { chat: { completions: { create: unknown } } } },
): void {
  Object.assign(client.chat.completions, {
    create: fake.client.chat.completions.create,
  });
}

/**
 * Deterministic embedding vector of the requested width.
 *
 * `generateEmbedding` compares the returned length against
 * `embeddingConfig.dimensions` and throws otherwise, so the fixture has to match
 * whatever the suite configured rather than a constant.
 */
export function embeddingVector(text: string, dimensions: number): number[] {
  return Array.from({ length: dimensions }, (_, index) => {
    const seed = text.charCodeAt(index % Math.max(1, text.length)) || 1;
    return (seed % 17) / 17;
  });
}

export interface EmbeddingFake {
  client: { embeddings: { create: ReturnType<typeof vi.fn> } };
  /** Every input text the application embedded, in order. */
  inputs: string[];
}

/** A client whose `embeddings.create` answers offline at the given width. */
export function embeddingFake(dimensions: number): EmbeddingFake {
  const inputs: string[] = [];
  const create = vi.fn((body: { input: string; model: string }) => {
    inputs.push(body.input);
    return Promise.resolve({
      object: "list",
      model: body.model,
      data: [
        {
          object: "embedding",
          index: 0,
          embedding: embeddingVector(body.input, dimensions),
        },
      ],
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  });
  return { client: { embeddings: { create } }, inputs };
}

/** Swaps the embeddings transport on a real client. */
export function installEmbeddingFake(
  client: OpenAI,
  fake: EmbeddingFake,
): void {
  Object.assign(client.embeddings, { create: fake.client.embeddings.create });
}

/** A real client pointing at an unroutable address, for config injection. */
export function offlineClient(): OpenAI {
  return new OpenAI({ apiKey: "test-key", baseURL: "http://127.0.0.1:1/v1" });
}
