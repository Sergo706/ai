import type { IncomingMessage, ServerResponse } from "node:http";
import type { StartRunBody, StreamFrame } from "./types";

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(text)),
  });
  res.end(text);
}

export async function readJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
    string,
    unknown
  >;
}

export function asString(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value;
}

export function asNumber(
  raw: Record<string, unknown>,
  key: string,
  fallback?: number,
): number {
  const value = raw[key];
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== "number") throw new Error(`${key} must be a number`);
  return value;
}

export function asStartBody(raw: Record<string, unknown>): StartRunBody {
  const {
    runId,
    phases,
    stepMs,
    name,
    publishEvents,
    failTransientAtPhase,
    pauseBeforeFailMs,
    pauseBeforeFinishMs,
  } = raw;
  if (typeof runId !== "string") throw new Error("runId must be a string");
  if (!Array.isArray(phases) || phases.some((p) => typeof p !== "string")) {
    throw new Error("phases must be a string array");
  }
  if (typeof stepMs !== "number") throw new Error("stepMs must be a number");
  const out: StartRunBody = { runId, phases: phases as string[], stepMs };

  if (typeof name === "string") out.name = name;

  if (publishEvents === true) out.publishEvents = true;
  if (typeof failTransientAtPhase === "string") {
    out.failTransientAtPhase = failTransientAtPhase;
  }

  if (typeof pauseBeforeFailMs === "number") {
    out.pauseBeforeFailMs = pauseBeforeFailMs;
  }

  if (typeof pauseBeforeFinishMs === "number") {
    out.pauseBeforeFinishMs = pauseBeforeFinishMs;
  }

  return out;
}

/** Stream a `ReadableStream<Uint8Array>` as a live `text/event-stream` HTTP response. */
export async function pipeSseStream(
  stream: ReadableStream<Uint8Array>,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.flushHeaders();

  const reader = stream.getReader();
  req.on("close", () => {
    void reader.cancel().catch(() => undefined);
  });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.writableEnded) res.write(value);
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
}

/** Drain a `ReadableStream<Uint8Array>` of SSE frames into structured entries. */
export async function drainSse(
  stream: ReadableStream<Uint8Array>,
): Promise<StreamFrame[]> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames: StreamFrame[] = [];

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let split = buffer.indexOf("\n\n");
    while (split !== -1) {
      const block = buffer.slice(0, split);
      buffer = buffer.slice(split + 2);
      split = buffer.indexOf("\n\n");
      let id: string | undefined;
      let dataLine: string | undefined;
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) id = line.slice(4);
        if (line.startsWith("data: ")) dataLine = line.slice(6);
      }
      if (dataLine !== undefined) {
        const parsed = JSON.parse(dataLine) as Record<string, unknown>;
        frames.push(id === undefined ? { data: parsed } : { id, data: parsed });
      }
    }
  }
  return frames;
}
