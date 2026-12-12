/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/restrict-template-expressions */
import { PDFParse } from "pdf-parse";
import type { ReadPdfParams } from "./types";

/**
 * Extract a PDF's text and metadata as Markdown.
 *
 * @param params - The PDF bytes, page limit, and whether to include metadata.
 * @returns Markdown with a metadata block and one `--- Page N ---` section per
 * page read.
 * @throws If the PDF cannot be parsed.
 * @example
 * ```ts
 * const markdown = await readPdf({ fileBuffer });
 * ```
 */
export async function readPdf(params: ReadPdfParams): Promise<string> {
  const { fileBuffer, maxPages = 0, includeMetadata = true } = params;
  const parser = new PDFParse({ data: fileBuffer });

  try {
    let output = "";
    const infoResult = await parser.getInfo({ parsePageInfo: true });

    if (includeMetadata) {
      const dates = infoResult.getDateNode();
      output += `## PDF Metadata\n`;
      output += `- Title: ${infoResult.info?.Title ?? "N/A"}\n`;
      output += `- Author: ${infoResult.info?.Author ?? "N/A"}\n`;
      output += `- Creator: ${infoResult.info?.Creator ?? "N/A"}\n`;
      output += `- Producer: ${infoResult.info?.Producer ?? "N/A"}\n`;
      output += `- Creation Date: ${dates.CreationDate ?? "N/A"}\n`;
      output += `- Modification Date: ${dates.ModDate ?? "N/A"}\n`;
      output += `- Total Pages: ${infoResult.total}\n\n`;
    }

    output += `## PDF Content`;

    const totalPagesToRead =
      maxPages > 0 ? Math.min(maxPages, infoResult.total) : infoResult.total;

    for (let i = 1; i <= totalPagesToRead; i++) {
      const pageResult = await parser.getText({ partial: [i] });
      output += `\n\n--- Page ${i} ---\n${pageResult.text.trim()}`;
    }

    return output;
  } catch (error) {
    throw new Error(`Failed to read PDF: ${(error as Error).message}`);
  } finally {
    await parser.destroy();
  }
}
