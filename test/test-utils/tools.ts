export interface ToolErrorPayload {
  code: string;
  message: string;
}

/**
 * Parse the JSON string returned by `toolError()` so tests can assert exact
 * error codes and messages directly.
 */
export function parseToolError(result: unknown): ToolErrorPayload {
  if (typeof result !== "string") {
    throw new Error(
      `Expected JSON string from toolError(), received ${typeof result}`,
    );
  }
  const parsed = JSON.parse(result) as { error?: ToolErrorPayload };
  if (
    parsed.error === undefined ||
    typeof parsed.error.code !== "string" ||
    typeof parsed.error.message !== "string"
  ) {
    throw new Error(`Expected { error: { code, message } }, got: ${result}`);
  }
  return parsed.error;
}
