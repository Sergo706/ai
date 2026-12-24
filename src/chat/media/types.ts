import { ToolImagePart } from "~~/src/types";

export interface RenderedToolResult {
  /** Text for the `role: "tool"` message: handler text followed by every text part. */
  text: string;
  /** Image parts for the synthetic user message. */
  images: ToolImagePart[];
}

export interface ToolMediaImage {
  toolName: string;
  toolCallId: string;
  part: ToolImagePart;
}
