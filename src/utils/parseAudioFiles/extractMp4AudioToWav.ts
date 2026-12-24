import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getConfiguration } from "~~/src/config";

const execFileAsync = promisify(execFile);

/**
 * Read the configured ffmpeg binary path, throwing when missing.
 *
 * @throws If `extractor.ffmpegBin` is not configured.
 */
export function requireFfmpegBin(): string {
  const bin = getConfiguration().extractor?.ffmpegBin;
  if (!bin) {
    throw new Error(
      "Configure ffmpeg in extractor.ffmpegBin first to transcribe MP4/M4A audio or video files.",
    );
  }
  return bin;
}

/**
 * Whether `extractor.ffmpegBin` is configured.
 *
 * Never throws, so callers that treat MP4/M4A media as optional can skip it and
 * warn.
 */
export function isFfmpegConfigured(): boolean {
  try {
    requireFfmpegBin();
    return true;
  } catch {
    return false;
  }
}

export async function extractMp4AudioToWav(
  inputPath: string,
  outputPath: string,
  ffmpegBin?: string,
): Promise<string> {
  const bin = ffmpegBin ?? requireFfmpegBin();
  try {
    await execFileAsync(bin, [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      inputPath,
      "-vn",
      "-acodec",
      "pcm_s16le",
      "-ar",
      "16000",
      "-ac",
      "1",
      outputPath,
    ]);
    return outputPath;
  } catch (err) {
    const detail =
      err instanceof Error && "stderr" in err && typeof err.stderr === "string"
        ? err.stderr.trim()
        : err instanceof Error
          ? err.message
          : String(err);
    throw new Error(
      `Failed to extract audio with ffmpeg${detail ? `: ${detail}` : ""}`,
    );
  }
}
