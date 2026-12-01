import { NotExtractableError } from "../summarizeErrors";
import { looksLikeBinaryBytes, PAYLOAD_SNIFF_BYTES } from "./binarySniff";

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readBoundedTextBytes(
  response: Response,
  url: string,
  maxTextBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => undefined);
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  if (!response.body) {
    const raw = new Uint8Array(await response.arrayBuffer());
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    if (looksLikeBinaryBytes(raw)) {
      throw new NotExtractableError(url, "binary-payload");
    }
    if (raw.byteLength > maxTextBytes) {
      return { bytes: raw.subarray(0, maxTextBytes), truncated: true };
    }
    return { bytes: raw, truncated: false };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const sniff = new Uint8Array(PAYLOAD_SNIFF_BYTES);
  let sniffLength = 0;
  let sniffCheckedFull = false;
  let totalBytes = 0;
  let truncated = false;

  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    for (;;) {
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      const { value, done } = await reader.read();
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      if (done) break;
      if (value.byteLength === 0) continue;

      if (sniffLength < PAYLOAD_SNIFF_BYTES) {
        const take = Math.min(
          PAYLOAD_SNIFF_BYTES - sniffLength,
          value.byteLength,
        );
        sniff.set(value.subarray(0, take), sniffLength);
        sniffLength += take;

        // Abort early on obvious binary signatures or NUL bytes before
        // buffering a large mislabeled binary response.
        if (
          sniffLength >= 16 &&
          looksLikeBinaryBytes(sniff.subarray(0, sniffLength))
        ) {
          await reader.cancel();
          throw new NotExtractableError(url, "binary-payload");
        }
        if (sniffLength === PAYLOAD_SNIFF_BYTES) {
          sniffCheckedFull = true;
        }
      }

      const remaining = maxTextBytes - totalBytes;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        await reader.cancel();
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  if (
    !sniffCheckedFull &&
    sniffLength > 0 &&
    looksLikeBinaryBytes(sniff.subarray(0, sniffLength))
  ) {
    throw new NotExtractableError(url, "binary-payload");
  }

  return { bytes: concatChunks(chunks, totalBytes), truncated };
}
