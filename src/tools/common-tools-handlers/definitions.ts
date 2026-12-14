import type { ChatCompletionTool } from "openai/resources";
import z from "zod";
import {
  documentParams,
  listDocumentsParams,
  pdfCreatorParams,
  spreadsheetCreatorParams,
  currencyParams,
} from "./schemas";
import { extractorParams } from "./extractor/schema";
import { datetimeParams } from "./getCurrentDatetime";
import { searchParams } from "../../models/searchDbDocs";

/**
 * Tool definitions for the generic tool loop.
 *
 * Only tools that need nothing but their arguments live here. Anything bound to
 * an application is defined by that application and passed in as `extra`.
 */

/** Every built-in tool this module can build a definition for. */
export type CommonToolName =
  | "get_document"
  | "list_documents"
  | "extractor"
  | "search_db"
  | "get_current_datetime"
  | "calculator"
  | "currencies_convertor"
  | "create_styled_spreadsheet"
  | "pdf_creator";

/** Arguments for {@link buildToolDefinitions}. */
export interface BuildToolDefinitionsArgs {
  /**
   * Which of the built-in tools to include.
   *
   * @default all of them
   */
  enabled?: readonly CommonToolName[];
  /** Additional definitions, e.g. the host's own tools or MCP tools. */
  extra?: readonly ChatCompletionTool[];
}

const COMMON_TOOLS: readonly ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "get_document",
      description:
        "READ the full text of one stored document. This is the only tool that pages through long text.\n" +
        "Every response reports chunkCount and nextChunkStart:\n" +
        "- Omit chunkStart and chunkEnd to get the first ~3000 tokens as one block plus truncated. Fine for a short document; for a long one it is only a sample.\n" +
        "- To read further, send BOTH chunkStart and chunkEnd, zero-based and INCLUSIVE, spanning at most 10 chunks (chunkEnd - chunkStart <= 9). Advance with the nextChunkStart of the previous response, which is null once the document is exhausted. Each chunk is at most ~1000 tokens.\n" +
        "Costs one cached read per window, so walk a long document in chunks instead of assuming one call returns all of it.",
      parameters: z.toJSONSchema(documentParams, { io: "input" }),
    },
  },
  {
    type: "function",
    function: {
      name: "list_documents",
      description:
        "List stored documents for the current user (newest first) with id, title, createdAt, chunkCount, metadata, and a short text preview.\n" +
        "Use this when the user asks what documents or files exist, or to discover a documentId before calling get_document.\n" +
        "Supports optional limit (1–100, default 20) and offset (default 0) pagination; check hasMore and total to walk additional pages.",
      parameters: z.toJSONSchema(listDocumentsParams, { io: "input" }),
    },
  },
  {
    type: "function",
    function: {
      name: "extractor",
      description:
        "Extract clean markdown content from one or more URLs. Use this to read the contents of web pages.",
      parameters: z.toJSONSchema(extractorParams, { io: "input" }),
    },
  },
  {
    type: "function",
    function: {
      name: "search_db",
      description:
        "Search the stored documents by meaning, using vector similarity over their chunks. Returns the best-matching chunks with their document id, chunk index, source and title. Use it to find which document answers a question, then get_document to read it in full.",
      parameters: z.toJSONSchema(searchParams, { io: "input" }),
    },
  },
  {
    type: "function",
    function: {
      name: "get_current_datetime",
      description:
        "Get the actual server clock as ISO UTC and formatted in an optional validated IANA timezone (default UTC).",
      parameters: z.toJSONSchema(datetimeParams, { io: "input" }),
    },
  },
  {
    type: "function",
    function: {
      name: "calculator",
      description:
        "Evaluate mathematical expressions. CRITICAL: You are strictly prohibited from computing math internally. You MUST call this tool for ANY addition, subtraction, multiplication, division, percentage, or aggregation, no matter how simple.",
      parameters: z.toJSONSchema(
        z.object({
          expression: z
            .string()
            .describe(
              "The mathematical expression to evaluate (e.g., '100 * 1.25', '500 / 12').",
            ),
        }),
        { io: "input" },
      ),
    },
  },
  {
    type: "function",
    function: {
      name: "currencies_convertor",
      description:
        "Convert an amount from one currency to another using real-time exchange rates.",
      parameters: z.toJSONSchema(currencyParams, { io: "input" }),
    },
  },
  {
    type: "function",
    function: {
      name: "create_styled_spreadsheet",
      description:
        "Create a styled Excel spreadsheet (XLSX) or CSV from JSON data. Supports custom columns, header styles, and data row styles (styles apply to XLSX only). The response includes a downloadUrl: give the user that exact link verbatim in your final answer, never the filename or a guessed URL.",
      parameters: z.toJSONSchema(spreadsheetCreatorParams, { io: "input" }),
    },
  },
  {
    type: "function",
    function: {
      name: "pdf_creator",
      description:
        "Create a new PDF document or modify an existing one with extensive styling and customization. Supports adding pages, drawing text, images, rectangles, and SVG paths, as well as rendering multi-column tables and code blocks whose backgrounds automatically size to their wrapped lines. Long code blocks paginate by default—when a block exceeds the remaining space on a page, it continues onto new pages while preserving its width, background, colors, styled segments, and links (set paginateCode to false to keep a code block on its original page). Code blocks accept optional styled segments for per-token colors and bold weights, and text, images, rectangles, and code blocks can carry clickable link annotations. The result includes a warnings array if boxes overlap (text, code panels, tables, images, rectangles) or a line falls outside the page; if this array is non-empty, fix the layout and regenerate the document before sharing it. The result also includes pageCount, the final number of pages after any automatic continuation; use it when reporting the document length. It also includes a downloadUrl: give the user that exact link verbatim in your final answer, never the filename or a guessed URL. If you draw page numbers or a table of contents yourself, set paginateCode to false and split long code blocks manually; automatic continuation pages shift the physical page count.",
      parameters: z.toJSONSchema(pdfCreatorParams, { io: "input" }),
    },
  },
];

/**
 * The tool definitions to hand the loop.
 *
 * Filtering preserves the declaration order in this module, so two callers that
 * enable the same set send the model the same list.
 *
 * @param args - Which built-in tools to include, plus any extra definitions.
 * @returns The selected definitions, followed by `extra`.
 * @example
 * ```ts
 * const tools = buildToolDefinitions({ enabled: ["calculator"] });
 * ```
 */
export function buildToolDefinitions(
  args: BuildToolDefinitionsArgs = {},
): ChatCompletionTool[] {
  const selected =
    args.enabled === undefined
      ? COMMON_TOOLS
      : COMMON_TOOLS.filter(
          (tool) =>
            tool.type === "function" &&
            args.enabled?.includes(tool.function.name as CommonToolName),
        );

  return [...selected, ...(args.extra ?? [])];
}
