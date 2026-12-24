/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { Buffer } from "node:buffer";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { chunkProcess } from "@riavzon/utils";
import { getConfiguration } from "~~/src/config";
import { WhisperCliRunner } from "./whisper-cli";
import {
  extractMp4AudioToWav,
  isFfmpegConfigured,
} from "./extractMp4AudioToWav";

export interface AudioError {
  filename: string;
  reason: string;
}

export interface AudioResult {
  filename: string;
  /** Original name from the File or URL, before sanitizing. */
  sourceName: string;
  mimeType: AllowedAudioMime;
  transcribe: string;
  sizeBytes: number;
}

export interface AudioResults {
  results: AudioResult[];
  errors: AudioError[];
  cleanup: () => Promise<void>;
}

interface Outcome {
  result?: AudioResult;
  error?: AudioError;
}

export interface AudioSingleInput {
  files: File | Uint8Array | Buffer | string | URL;
  isLongAudioFile: boolean;
}

export type AudioInput = AudioSingleInput[];

export const ALLOWED_AUDIO_MIMES = [
  "audio/mpeg",
  "audio/wav",
  "audio/mp4",
  "audio/ogg",
] as const;

export type AllowedAudioMime = (typeof ALLOWED_AUDIO_MIMES)[number];

export interface ParseAudioOptions {
  /** Allowed MIME types. Defaults to mp3, wav, m4a, ogg. */
  allowedMimes?: readonly AllowedAudioMime[];
  /** Max audio size in bytes. Defaults to 25 MB (standard Whisper/STT limit). */
  maxBytes?: number;
  /**
   * When true (default), fetches `http(s)://` URLs and transcribes the bytes.
   * When false, a remote URL is rejected with a per-file error; pass downloaded
   * bytes instead.
   */
  fetchRemoteUrls?: boolean;
  /** Custom parent temp directory. Defaults to a fresh os.tmpdir() subfolder. */
  tempDir?: string;
  /** Fetch timeout in milliseconds for remote http(s):// URLs. Defaults to 30_000 (30s). */
  fetchTimeoutMs?: number;
  /** Max files transcribed concurrently. Defaults to 5. */
  concurrency?: number;
}

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024; // 25 MB
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_CONCURRENCY = 5;

const AUDIO_MIME_EXT: Record<AllowedAudioMime, string> = {
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/mp4": "m4a",
  "audio/ogg": "ogg",
};

function isMp3FrameSync(buf: Buffer, offset: number): boolean {
  if (offset + 4 > buf.length) return false;
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];

  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return false;

  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const bitrateIdx = (b2 >> 4) & 0x0f;
  const sampleIdx = (b2 >> 2) & 0x03;

  return (
    versionBits !== 0x01 &&
    layerBits === 0x01 &&
    bitrateIdx !== 0x00 &&
    bitrateIdx !== 0x0f &&
    sampleIdx !== 0x03
  );
}

// eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
function detectAudioMime(buf: Buffer): AllowedAudioMime | string | null {
  if (buf.length < 4) return null;

  // WAV
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WAVE"
  ) {
    return "audio/wav";
  }

  //  OGG
  if (
    buf[0] === 0x4f &&
    buf[1] === 0x67 &&
    buf[2] === 0x67 &&
    buf[3] === 0x53
  ) {
    return "audio/ogg";
  }

  // M4A / MP4 container
  if (buf.length >= 12 && buf.toString("ascii", 4, 8) === "ftyp") {
    const majorBrand = buf.toString("ascii", 8, 12);
    const boxSize = Math.min(buf.readUInt32BE(0), buf.length, 64);
    const brands: string[] = [majorBrand];
    for (let pos = 16; pos + 4 <= boxSize; pos += 4) {
      brands.push(buf.toString("ascii", pos, pos + 4));
    }

    // Explicit M4A
    if (
      brands.some((b) =>
        [
          "M4A ",
          "M4B ",
          "M4P ",
          "mp42",
          "mp41",
          "isom",
          "iso2",
          "dash",
        ].includes(b),
      )
    ) {
      return "audio/mp4";
    }
  }

  // MP3
  if (
    buf.length >= 10 &&
    buf[0] === 0x49 && // 'I'
    buf[1] === 0x44 && // 'D'
    buf[2] === 0x33 && // '3'
    buf[3] < 0xff &&
    buf[4] < 0xff
  ) {
    const id3Size =
      ((buf[6] & 0x7f) << 21) |
      ((buf[7] & 0x7f) << 14) |
      ((buf[8] & 0x7f) << 7) |
      (buf[9] & 0x7f);
    const frameOffset = 10 + id3Size;
    if (frameOffset + 4 <= buf.length) {
      let pos = frameOffset;
      while (
        pos < Math.min(frameOffset + 2048, buf.length - 4) &&
        buf[pos] === 0x00
      ) {
        pos++;
      }
      if (pos + 4 <= buf.length && isMp3FrameSync(buf, pos)) {
        return "audio/mpeg";
      }
    }
    return "audio/mpeg";
  }

  if (isMp3FrameSync(buf, 0)) {
    return "audio/mpeg";
  }

  if (buf.toString("ascii", 0, 4) === "fLaC") return "audio/flac";
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "FORM" &&
    (buf.toString("ascii", 8, 12) === "AIFF" ||
      buf.toString("ascii", 8, 12) === "AIFC")
  ) {
    return "audio/aiff";
  }
  if (
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return "audio/webm";
  }

  return null;
}

function sanitizeFilename(name: string, index: number, ext: string): string {
  const base = basename(name)
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);

  const safeStem = base || `audio_${index}`;
  return `${index}_${safeStem}.${ext}`;
}

function filenameFromUrl(url: URL, fallback: string): string {
  const seg = url.pathname.split("/").filter(Boolean).pop();
  if (!seg) return fallback;
  try {
    return decodeURIComponent(seg) || fallback;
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
    headers: { Accept: "audio/*,*/*;q=0.8" },
  });

  if (!res.ok) {
    throw new Error(
      `Failed to fetch audio URL (HTTP ${res.status} ${res.statusText})`,
    );
  }

  const contentLength = res.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error(
      `Remote audio exceeds max size of ${maxBytes} bytes (Content-Length: ${contentLength} bytes)`,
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
      throw new Error(`Remote audio exceeds max size of ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
  }

  return Buffer.concat(chunks, total);
}

async function resolveBinaryInput(
  audio: File | Uint8Array | Buffer,
): Promise<Buffer> {
  if (audio instanceof File) {
    return Buffer.from(await audio.arrayBuffer());
  }
  return Buffer.isBuffer(audio)
    ? audio
    : Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
}

/** Validated whisper.cpp settings from the `extractor` configuration. */
export interface WhisperConfig {
  bin: string;
  modelPath: string;
  vadModelPath: string;
}

/**
 * Read the whisper.cpp settings, throwing when any is missing.
 *
 * @throws If `extractor.whisperCppBin`, `extractor.whisperCppModelPath`, or
 * `extractor.whisperCppModelVadPath` is not configured.
 */
export function requireWhisperConfig(): WhisperConfig {
  const config = getConfiguration().extractor;

  if (
    !config?.whisperCppBin ||
    !config.whisperCppModelPath ||
    !config.whisperCppModelVadPath
  ) {
    throw new Error(`
      Configure whisper.cpp in extractor.whisperCppBin, extractor.whisperCppModelPath, and extractor.whisperCppModelVadPath first to transcribe audio / video files.
      `);
  }

  return {
    bin: config.whisperCppBin,
    modelPath: config.whisperCppModelPath,
    vadModelPath: config.whisperCppModelVadPath,
  };
}

/**
 * Whether whisper.cpp has the three required paths configured.
 *
 * Never throws, so callers that treat audio as optional can skip it and warn.
 */
export function isWhisperConfigured(): boolean {
  try {
    requireWhisperConfig();
    return true;
  } catch {
    return false;
  }
}

export async function parseAudioFiles(
  audios: AudioInput,
  options: ParseAudioOptions = {},
): Promise<AudioResults> {
  const allowed = new Set<string>(options.allowedMimes ?? ALLOWED_AUDIO_MIMES);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const fetchRemote = options.fetchRemoteUrls ?? true;
  const timeoutMs = options.fetchTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  if (!Number.isInteger(concurrency) || concurrency <= 0) {
    throw new Error("concurrency must be a positive integer");
  }

  if (audios.length === 0) {
    return { results: [], errors: [], cleanup: () => Promise.resolve() };
  }

  const { bin, modelPath, vadModelPath } = requireWhisperConfig();
  const whisper = new WhisperCliRunner({ bin, modelPath, vadModelPath });

  const createdOwnTempDir = !options.tempDir;
  const targetDir =
    options.tempDir ?? (await mkdtemp(join(tmpdir(), "parsed-audio-")));

  const outcomes = new Array<Outcome>(audios.length);

  const processEntry = async (
    entry: AudioSingleInput,
    index: number,
  ): Promise<Outcome> => {
    const { files: audio, isLongAudioFile } = entry;
    const defaultName = `audio_${index}`;
    let rawName = defaultName;

    try {
      let buffer: Buffer;

      if (typeof audio === "string" || audio instanceof URL) {
        const trimmed =
          typeof audio === "string" ? audio.trim() : audio.toString();

        if (!trimmed) {
          return { error: { filename: rawName, reason: "Empty audio string" } };
        }

        if (/^data:/i.test(trimmed)) {
          rawName = `${defaultName}_data_uri`;
          buffer = parseDataUri(trimmed);
        } else if (/^https?:\/\//i.test(trimmed)) {
          let parsedUrl: URL;
          try {
            parsedUrl = audio instanceof URL ? audio : new URL(trimmed);
          } catch {
            return {
              error: { filename: trimmed, reason: "Invalid URL syntax" },
            };
          }

          rawName = filenameFromUrl(parsedUrl, defaultName);

          if (!fetchRemote) {
            return {
              error: {
                filename: rawName,
                reason: "Remote audio fetching is disabled",
              },
            };
          }

          buffer = await fetchUrlToBuffer(parsedUrl, maxBytes, timeoutMs);
        } else {
          return {
            error: {
              filename: trimmed.slice(0, 64),
              reason:
                "Unsupported string input: expected an http(s):// URL or data:<mime>;base64,... URI",
            },
          };
        }
      } else {
        if (audio instanceof File && audio.name) {
          rawName = audio.name;
        }

        if (audio instanceof File && audio.size > maxBytes) {
          return {
            error: {
              filename: rawName,
              reason: `Audio exceeds max size of ${maxBytes} bytes (got ${audio.size} bytes)`,
            },
          };
        }
        buffer = await resolveBinaryInput(audio);
      }

      if (buffer.byteLength === 0) {
        return { error: { filename: rawName, reason: "Empty audio buffer" } };
      }
      if (buffer.byteLength > maxBytes) {
        return {
          error: {
            filename: rawName,
            reason: `Audio exceeds max size of ${maxBytes} bytes (got ${buffer.byteLength} bytes)`,
          },
        };
      }
      const detectedMime = detectAudioMime(buffer);
      if (!detectedMime) {
        return {
          error: {
            filename: rawName,
            reason: "Unrecognized or non-audio binary format",
          },
        };
      }
      if (!allowed.has(detectedMime)) {
        return {
          error: {
            filename: rawName,
            reason: `Unsupported audio format "${detectedMime}" (allowed: ${[...allowed].join(", ")})`,
          },
        };
      }
      const mimeType = detectedMime as AllowedAudioMime;
      if (mimeType === "audio/mp4" && !isFfmpegConfigured()) {
        getConfiguration().logger.warn(
          { filename: rawName },
          "ffmpeg is not configured; skipping MP4/M4A file",
        );
        return {};
      }
      const ext = AUDIO_MIME_EXT[mimeType];
      const safeName = sanitizeFilename(rawName, index, ext);
      const filePath = join(targetDir, safeName);
      await writeFile(filePath, buffer);

      let convertedWavPath: string | undefined;
      let result: Awaited<ReturnType<WhisperCliRunner["transcribe"]>>;
      try {
        let transcribePath = filePath;
        if (mimeType === "audio/mp4") {
          convertedWavPath = `${filePath}.wav`;
          transcribePath = await extractMp4AudioToWav(
            filePath,
            convertedWavPath,
          );
        }
        result = await whisper.transcribe(transcribePath, isLongAudioFile);
      } finally {
        if (convertedWavPath !== undefined) {
          await rm(convertedWavPath, { force: true }).catch(() => undefined);
        }
      }

      return {
        result: {
          filename: safeName,
          sourceName: rawName,
          mimeType,
          transcribe: result.data.fullText,
          sizeBytes: buffer.byteLength,
        },
        error: result.ok
          ? undefined
          : { filename: rawName, reason: "Error transcribing this file" },
      };
    } catch (err) {
      return {
        error: {
          filename: rawName,
          reason:
            err instanceof Error ? err.message : "Failed to parse audio file",
        },
      };
    }
  };

  await chunkProcess(audios, concurrency, async (chunk, startIndex) => {
    await Promise.all(
      chunk.map(async (entry, offset) => {
        const index = startIndex + offset;
        outcomes[index] = await processEntry(entry, index);
      }),
    );
  });

  const results = outcomes.flatMap((outcome) =>
    outcome.result ? [outcome.result] : [],
  );
  const errors = outcomes.flatMap((outcome) =>
    outcome.error ? [outcome.error] : [],
  );

  return {
    results,
    errors,
    cleanup: async () => {
      if (createdOwnTempDir) {
        await rm(targetDir, { recursive: true, force: true });
      } else {
        await Promise.all(
          results.map((r) => rm(join(targetDir, r.filename), { force: true })),
        );
      }
    },
  };
}
