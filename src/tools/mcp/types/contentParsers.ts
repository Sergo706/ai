import { ParsedFilePart } from "~~/src/types";
import type { ParseFileLimits } from "../../../utils/documentParser";
import type { ParseImagesOptions } from "../../../utils/imageTypeTob64";
import type { ParseAudioOptions } from "../../../utils/parseAudioFiles/parseAudioFiles";

/** Image content parser config. */
export type McpImageParserOptions =
  { enabled: false } | ({ enabled: true } & ParseImagesOptions);

/** Audio content parser config. */
export type McpAudioParserOptions =
  { enabled: false } | ({ enabled: true } & ParseAudioOptions);

/** Resource blob/document parser config. */
export type McpDocumentParserOptions =
  { enabled: false } | ({ enabled: true } & ParseFileLimits);

/**
 * Parsing for binary tool-result and resource content blocks.
 *
 * Text blocks, text resources, and resource links are always kept. Binary
 * blocks go through the matching parser and fold into text: documents and text
 * blobs as `<file>`, audio as `<video_transcript>`, and images as an `<image>`
 * marker carrying the detected MIME type and size.
 *
 * A parser that fails, or needs an unconfigured dependency, logs a warning and
 * skips that block. It never fails the tool call.
 */
export interface McpContentParserOptions {
  /**
   * Master switch for binary content parsing.
   *
   * Set `false` to keep only text blocks and drop every binary block.
   *
   * @default true
   */
  enabled?: boolean;
  /** Image blocks. Defaults to enabled with parser defaults. */
  images?: McpImageParserOptions;
  /** Audio blocks. Defaults to enabled with parser defaults. */
  audio?: McpAudioParserOptions;
  /** Resource blobs containing documents or text. Defaults to enabled. */
  documents?: McpDocumentParserOptions;
}

export interface BlockResult {
  /** Text for `contentToText` (prompts and resources), in block order. */
  rendered: string;
  /** Plain text that belongs in the tool result itself. */
  result: string;
  /** Attachment parts produced by this block. */
  parts: ParsedFilePart[];
}

export interface CollectedContent {
  /** Rendered text in block order, including markers and attachment text. */
  text: string;
  /** Plain tool result text, excluding attachment-derived text. */
  resultText: string;
  /** Attachment parts in block order. */
  parts: ParsedFilePart[];
}
