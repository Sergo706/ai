import { createHash } from "node:crypto";
import { isStdioConfig } from "./peers";
import type { McpServerConfig } from "./types/config";

/** Returns the lowercase SHA-256 hex digest of `value`. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Returns a deterministic SHA-256 fingerprint for an MCP server's transport
 * endpoint (normalized HTTP URL, or stdio command, args, and cwd).
 *
 * Used to scope cache keys per endpoint so distinct servers advertising the
 * same self-reported `serverInfo` never collide.
 */
export function mcpServerKey(config: McpServerConfig): string {
  if (isStdioConfig(config)) {
    return sha256Hex(
      JSON.stringify([
        "stdio",
        config.command,
        config.args ?? [],
        config.cwd ?? "",
      ]),
    );
  }
  const href =
    typeof config.url === "string" ? new URL(config.url).href : config.url.href;
  return sha256Hex(JSON.stringify(["http", href]));
}
