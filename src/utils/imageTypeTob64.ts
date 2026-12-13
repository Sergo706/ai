/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { Buffer, File } from "node:buffer";
import { chunkProcess } from "@riavzon/utils";

export interface Errors {
  filename: string;
  reason: string;
}

export interface Result {
  filename: string;
  mimeType: string;
  b64: string;
}

export interface ImageResults {
  results: Result[];
  errors: Errors[];
}

interface Outcome {
  result?: Result;
  error?: Errors;
}

export type ImageInput = File | Uint8Array | Buffer | string | URL;

export const UNIVERSAL_LLM_IMAGE_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
] as const;

export interface ParseImagesOptions {
  /**
   * Allowed MIME types. Defaults to UNIVERSAL_LLM_IMAGE_MIMES (jpeg, png,
   * webp, gif).
   *
   * Passing a list replaces the default. The detector also recognizes AVIF,
   * HEIC/HEIF, JPEG XL, JPEG 2000, BMP, TIFF, ICO, and SVG when you add them.
   */
  allowedMimes?: readonly string[];
  /** Max raw image size in bytes before Base64 encoding. Defaults to 20 MB. */
  maxBytes?: number;
  /**
   * When true (default), fetches http(s):// URLs, validates magic bytes, and converts to data: URIs.
   * When false, validates URL syntax and passes the http(s):// URL string straight through in `b64`.
   */
  fetchRemoteUrls?: boolean;
  /** Fetch timeout in milliseconds for remote URLs. Defaults to 15_000 (15s). */
  fetchTimeoutMs?: number;
  /** Max images processed concurrently. Defaults to 10. */
  concurrency?: number;
}

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CONCURRENCY = 10;

const MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/jxl": "jxl",
  "image/jp2": "jp2",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/x-icon": "ico",
  "image/svg+xml": "svg",
};

const EXT_MIME: Record<string, string> = Object.fromEntries(
  Object.entries(MIME_EXT).map(([mime, ext]) => [ext, mime]),
);
EXT_MIME.jpeg = "image/jpeg";

function detectImageMime(buf: Buffer): string | null {
  if (buf.length < 2) return null;

  // JPEG XL
  if (buf[0] === 0xff && buf[1] === 0x0a) return "image/jxl";

  if (buf.length < 4) return null;

  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)
    return "image/jpeg";

  // PNG / APNG
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }

  // GIF
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }

  // JPEG XL
  if (
    buf.length >= 12 &&
    buf[0] === 0x00 &&
    buf[1] === 0x00 &&
    buf[2] === 0x00 &&
    buf[3] === 0x0c &&
    buf.toString("ascii", 4, 8) === "JXL " &&
    buf[8] === 0x0d &&
    buf[9] === 0x0a &&
    buf[10] === 0x87 &&
    buf[11] === 0x0a
  ) {
    return "image/jxl";
  }

  // JPEG 2000
  if (
    (buf[0] === 0xff &&
      buf[1] === 0x4f &&
      buf[2] === 0xff &&
      buf[3] === 0x51) ||
    (buf.length >= 12 &&
      buf[0] === 0x00 &&
      buf[1] === 0x00 &&
      buf[2] === 0x00 &&
      buf[3] === 0x0c &&
      buf.toString("ascii", 4, 8) === "jP  ")
  ) {
    return "image/jp2";
  }

  // ISO BMFF AVIF / HEIC / HEIF
  if (buf.length >= 12 && buf.toString("ascii", 4, 8) === "ftyp") {
    const boxSize = Math.min(buf.readUInt32BE(0), buf.length, 64);
    const brands: string[] = [buf.toString("ascii", 8, 12)];
    for (let pos = 16; pos + 4 <= boxSize; pos += 4) {
      brands.push(buf.toString("ascii", pos, pos + 4));
    }

    if (brands.some((b) => b === "avif" || b === "avis" || b === "avio")) {
      return "image/avif";
    }
    if (
      brands.some((b) =>
        [
          "heic",
          "heix",
          "hevc",
          "hevx",
          "heim",
          "heis",
          "hevm",
          "hevs",
        ].includes(b),
      )
    ) {
      return "image/heic";
    }
    if (brands.some((b) => b === "mif1" || b === "msf1")) {
      return "image/heif";
    }
  }

  // BMP
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";

  // TIFF & BigTIFF
  if (
    (buf[0] === 0x49 &&
      buf[1] === 0x49 &&
      (buf[2] === 0x2a || buf[2] === 0x2b) &&
      buf[3] === 0x00) ||
    (buf[0] === 0x4d &&
      buf[1] === 0x4d &&
      buf[2] === 0x00 &&
      (buf[3] === 0x2a || buf[3] === 0x2b))
  ) {
    return "image/tiff";
  }

  // ICO / CUR
  if (
    buf[0] === 0x00 &&
    buf[1] === 0x00 &&
    (buf[2] === 0x01 || buf[2] === 0x02) &&
    buf[3] === 0x00
  ) {
    return "image/x-icon";
  }

  // SVG
  const head = buf
    .subarray(0, 1024)
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .trimStart();
  if (
    head.startsWith("<svg") ||
    (head.startsWith("<?xml") && head.includes("<svg"))
  ) {
    return "image/svg+xml";
  }

  return null;
}

function filenameFromUrl(url: URL, fallback: string): string {
  const seg = url.pathname.split("/").filter(Boolean).pop();
  if (!seg) return fallback;
  try {
    const decoded = decodeURIComponent(seg);
    return decoded || fallback;
  } catch {
    return seg;
  }
}

function parseDataUri(input: string): Buffer {
  const commaIdx = input.indexOf(",");
  if (commaIdx === -1) {
    throw new Error("Malformed data URI: missing comma separator");
  }
  const meta = input.slice(5, commaIdx);
  const payload = input.slice(commaIdx + 1);
  const isBase64 = meta
    .split(";")
    .some((part) => part.trim().toLowerCase() === "base64");

  if (isBase64) {
    const clean = payload.replace(/\s+/g, "");
    if (!clean || clean.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(clean)) {
      throw new Error("Malformed Base64 payload in data URI");
    }
    return Buffer.from(clean, "base64");
  }

  return Buffer.from(decodeURIComponent(payload), "utf8");
}

async function fetchUrlToBuffer(
  url: URL,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: "image/*,*/*;q=0.8" },
  });

  if (!res.ok) {
    throw new Error(
      `Failed to fetch image URL (HTTP ${res.status} ${res.statusText})`,
    );
  }

  const contentLength = res.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error(
      `Remote image exceeds max size of ${maxBytes} bytes (Content-Length: ${contentLength} bytes)`,
    );
  }

  if (!res.body) {
    throw new Error("Remote URL returned an empty response body");
  }

  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new Error(`Remote image exceeds max size of ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }

  return Buffer.concat(chunks, total);
}

async function resolveBinaryInput(
  image: File | Uint8Array | Buffer,
): Promise<Buffer> {
  if (image instanceof File) {
    return Buffer.from(await image.arrayBuffer());
  }
  return Buffer.isBuffer(image)
    ? image
    : Buffer.from(image.buffer, image.byteOffset, image.byteLength);
}

export async function parseImagesToB64(
  images: ImageInput[],
  options: ParseImagesOptions = {},
): Promise<ImageResults> {
  const allowed = new Set(options.allowedMimes ?? UNIVERSAL_LLM_IMAGE_MIMES);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const fetchRemote = options.fetchRemoteUrls ?? true;
  const timeoutMs = options.fetchTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  if (!Number.isInteger(concurrency) || concurrency <= 0) {
    throw new Error("concurrency must be a positive integer");
  }

  const outcomes = new Array<Outcome>(images.length);

  const processEntry = async (
    image: ImageInput,
    index: number,
  ): Promise<Outcome> => {
    const defaultName = `image_${index}`;
    let rawName = defaultName;
    let hasExplicitName = false;

    try {
      let buffer: Buffer;
      if (typeof image === "string" || image instanceof URL) {
        const trimmed =
          typeof image === "string" ? image.trim() : image.toString();

        if (!trimmed) {
          return { error: { filename: rawName, reason: "Empty image string" } };
        }

        if (/^data:/i.test(trimmed)) {
          rawName = `${defaultName}_data_uri`;
          buffer = parseDataUri(trimmed);
        } else if (/^https?:\/\//i.test(trimmed)) {
          let parsedUrl: URL;
          try {
            parsedUrl = image instanceof URL ? image : new URL(trimmed);
          } catch {
            return {
              error: { filename: trimmed, reason: "Invalid URL syntax" },
            };
          }

          const extracted = filenameFromUrl(parsedUrl, defaultName);

          rawName = extracted;
          hasExplicitName =
            extracted !== defaultName && extracted.includes(".");

          if (!fetchRemote) {
            const ext = extracted.split(".").pop()?.toLowerCase() ?? "";
            const guessedMime = EXT_MIME[ext] ?? "image/unknown";
            return {
              result: {
                filename: rawName,
                mimeType: guessedMime,
                b64: parsedUrl.toString(),
              },
            };
          }

          buffer = await fetchUrlToBuffer(parsedUrl, maxBytes, timeoutMs);
        } else {
          return {
            error: {
              filename: trimmed.slice(0, 64),
              reason:
                "Unsupported string input: expected an http(s):// URL or data:;base64,... URI",
            },
          };
        }
      } else {
        if (image instanceof File && image.name) {
          rawName = image.name;
          hasExplicitName = true;
        }
        if (image instanceof File && image.size > maxBytes) {
          return {
            error: {
              filename: rawName,
              reason: `Image exceeds max size of ${maxBytes} bytes (got ${image.size} bytes)`,
            },
          };
        }
        buffer = await resolveBinaryInput(image);
      }

      if (buffer.byteLength === 0) {
        return { error: { filename: rawName, reason: "Empty image buffer" } };
      }
      if (buffer.byteLength > maxBytes) {
        return {
          error: {
            filename: rawName,
            reason: `Image exceeds max size of ${maxBytes} bytes (got ${buffer.byteLength} bytes)`,
          },
        };
      }
      const mimeType = detectImageMime(buffer);
      if (!mimeType) {
        return {
          error: {
            filename: rawName,
            reason: "Unrecognized or non-image binary format",
          },
        };
      }
      if (!allowed.has(mimeType)) {
        return {
          error: {
            filename: rawName,
            reason: `Unsupported image format "${mimeType}" for LLM input (allowed: ${[...allowed].join(", ")})`,
          },
        };
      }
      const ext = MIME_EXT[mimeType];
      const filename = hasExplicitName
        ? rawName
        : ext
          ? `${rawName}.${ext}`
          : rawName;
      return {
        result: {
          filename,
          mimeType,
          b64: `data:${mimeType};base64,${buffer.toString("base64")}`,
        },
      };
    } catch (err) {
      return {
        error: {
          filename: rawName,
          reason: err instanceof Error ? err.message : "Failed to parse image",
        },
      };
    }
  };

  await chunkProcess(images, concurrency, async (chunk, startIndex) => {
    await Promise.all(
      chunk.map(async (image, offset) => {
        const index = startIndex + offset;
        outcomes[index] = await processEntry(image, index);
      }),
    );
  });

  return {
    results: outcomes.flatMap((outcome) =>
      outcome.result ? [outcome.result] : [],
    ),
    errors: outcomes.flatMap((outcome) =>
      outcome.error ? [outcome.error] : [],
    ),
  };
}
