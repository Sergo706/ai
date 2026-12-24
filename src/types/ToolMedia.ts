import type { ParseFileLimits } from "../utils/documentParser";
import type { ParseImagesOptions } from "../utils/imageTypeTob64";
import type { ParseAudioOptions } from "../utils/parseAudioFiles/parseAudioFiles";
import type { ImageDetail } from "./MessageContent";

/** Image forwarding for tool results. Disabled unless `enabled` is `true`. */
export interface ToolImageMediaOptions extends ParseImagesOptions {
  /**
   * Forward tool-returned images to the model as `image_url` parts.
   *
   * Keep this off for text-only models, which reject `image_url` content.
   *
   * @default false
   */
  enabled?: boolean;
  /**
   * OpenAI image `detail` hint for forwarded tool images.
   *
   * @default "auto"
   */
  detail?: ImageDetail;
  /**
   * Maximum images injected into one tool round's synthetic user message.
   *
   * @default 4
   */
  maxImagesPerRound?: number;
  /**
   * Maximum images persisted from one turn into the trace.
   *
   * @default 8
   */
  maxImagesPerTurn?: number;
}

/** Document parsing for raw files returned through `toolResult()`. */
export interface ToolDocumentMediaOptions extends ParseFileLimits {
  /**
   * Parse document files returned by custom tools into `<file>` text parts.
   *
   * @default false
   */
  enabled?: boolean;
}

/** Audio transcription for raw files returned through `toolResult()`. */
export interface ToolAudioMediaOptions extends ParseAudioOptions {
  /**
   * Transcribe audio files returned by custom tools into `<video_transcript>` text parts.
   *
   * @default false
   */
  enabled?: boolean;
}

/** Binary media handling for tool results. Every branch defaults to off. */
export interface ToolLoopMediaOptions {
  /** Forward tool-returned images to the model. */
  images?: ToolImageMediaOptions;
  /** Parse tool-returned documents into text parts. */
  documents?: ToolDocumentMediaOptions;
  /** Transcribe tool-returned audio into text parts. */
  audio?: ToolAudioMediaOptions;
  /** Shared byte limit inherited by enabled branches unless overridden. */
  maxBytes?: number;
  /** Shared parser concurrency for tool-returned files. */
  concurrency?: number;
}
