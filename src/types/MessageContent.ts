/** OpenAI image `detail` hint. */
export type ImageDetail = "auto" | "low" | "high";

/**
 * One parsed attachment part stored on a user message.
 *
 * Text parts come from documents and audio/video transcripts; image parts are
 * the encoded image payload. The user's prompt is stored separately in
 * `messages.content` and appended when the provider payload is built.
 */
export type ParsedFilePart =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "image_url";
      image_url: {
        url: string;
        detail: ImageDetail;
      };
    };

export type ToolImagePart = Extract<ParsedFilePart, { type: "image_url" }>;
