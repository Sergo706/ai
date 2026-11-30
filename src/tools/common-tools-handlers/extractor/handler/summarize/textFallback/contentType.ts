const ASSET_CONTENT_TYPE_PREFIX =
  "Unsupported content-type for HTML document fetch: ";

const TEXT_APPLICATION_TYPES = new Set([
  "application/json",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/graphql",
  "application/sql",
  "application/ndjson",
  "application/x-ndjson",
  "application/jsonl",
  "application/jsonlines",
]);

export function extractAssetErrorContentType(error: Error): string | null {
  if (!error.message.startsWith(ASSET_CONTENT_TYPE_PREFIX)) return null;

  const detail = error.message.slice(ASSET_CONTENT_TYPE_PREFIX.length).trim();

  if (detail.length === 0 || detail.toLowerCase() === "missing") return null;

  return detail;
}

export function normalizeMimeType(
  contentType: string | null | undefined,
): string | null {
  if (!contentType) return null;
  const mime = contentType.split(";")[0].trim().toLowerCase();
  return mime.length > 0 ? mime : null;
}

export function isExtractableTextContentType(
  contentType: string | null | undefined,
): boolean {
  const mime = normalizeMimeType(contentType);
  if (!mime) return false;
  if (mime.startsWith("text/")) return true;
  if (TEXT_APPLICATION_TYPES.has(mime)) return true;
  return (
    mime.startsWith("application/") &&
    (mime.endsWith("+json") || mime.endsWith("+xml"))
  );
}

export function isMarkdownMime(mime: string | null): boolean {
  return mime === "text/markdown" || mime === "text/x-markdown";
}

export function parseCharset(contentType: string | null | undefined): string {
  if (!contentType) return "utf-8";
  const match = /;\s*charset\s*=\s*"?([^\s;"]+)"?/i.exec(contentType);
  const charset = match ? match[1].trim() : "";
  return charset.length > 0 ? charset : "utf-8";
}

export function createTextDecoder(charset: string): TextDecoder {
  try {
    return new TextDecoder(charset);
  } catch {
    return new TextDecoder("utf-8");
  }
}
