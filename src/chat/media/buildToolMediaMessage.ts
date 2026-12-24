import type {
  ChatCompletionContentPart,
  ChatCompletionUserMessageParam,
} from "openai/resources";
import type { ImageDetail } from "../attachments";
import type { ToolMediaImage } from "./types";
import { TOOL_MEDIA_MESSAGE_PREFIX } from "./utils";

export function buildToolMediaMessage(
  images: readonly ToolMediaImage[],
  options: {
    maxImages?: number;
    round?: number;
    detail?: ImageDetail;
  } = {},
): ChatCompletionUserMessageParam | undefined {
  if (images.length === 0) return undefined;

  const cap = Math.max(0, Math.floor(options.maxImages ?? 4));
  if (cap === 0) return undefined;
  const kept = images.slice(0, cap);
  const omitted = images.length - kept.length;
  const sources = [...new Set(kept.map((item) => item.toolName))].join(", ");

  const omittedNote =
    omitted > 0
      ? ` (${String(omitted)} additional image(s) omitted by the image cap)`
      : "";

  const roundLabel =
    options.round === undefined ? "" : ` from round ${String(options.round)}`;

  const content: ChatCompletionContentPart[] = [
    {
      type: "text",
      text: `${TOOL_MEDIA_MESSAGE_PREFIX}${roundLabel} from ${sources}${omittedNote}. Inspect these images to continue your task:]`,
    },
    ...kept.map((item) => ({
      type: "image_url" as const,
      image_url:
        options.detail === undefined
          ? item.part.image_url
          : { ...item.part.image_url, detail: options.detail },
    })),
  ];

  return { role: "user", content };
}
