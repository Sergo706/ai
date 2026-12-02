export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Poll `read` until it returns a truthy value (non-null, non-undefined,
 * non-false) or throw a descriptive timeout error.
 */
export async function eventually<T>(
  read: () =>
    Promise<T | null | undefined | false> | T | null | undefined | false,
  what: string,
  timeoutMs = 30_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== null && value !== undefined && value !== false) {
        return value;
      }
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const detail =
    lastError instanceof Error ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out waiting for ${what}${detail}`);
}

/** ISO-8601 timestamp `ms` milliseconds in the past (for stale-lease tests). */
export function longAgo(ms = 60_000): string {
  return new Date(Date.now() - ms).toISOString();
}
