import { sleep } from "./async";

/** Drain a UTF-8 byte stream into a single string until EOF. */
export async function drainStream(
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return text;
}

/**
 * Drain every chunk already queued on a live stream without waiting for EOF,
 * cancelling the reader once `idleMs` passes with no new chunk.
 */
export async function drainAvailable(
  stream: ReadableStream<Uint8Array>,
  idleMs = 5,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const next = await Promise.race([
        reader.read(),
        sleep(idleMs).then(() => null),
      ]);
      if (next === null || next.done) break;
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return text;
}

/** Drain an SSE byte stream and split it into non-empty `\n\n`-delimited blocks. */
export async function drainSseBlocks(
  stream: ReadableStream<Uint8Array>,
): Promise<string[]> {
  const raw = await drainStream(stream);
  return raw.split("\n\n").filter((block) => block.trim() !== "");
}
