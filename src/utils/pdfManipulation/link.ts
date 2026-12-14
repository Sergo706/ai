import type { PDFPage, PDFString } from "pdf-lib";

/** A link rectangle in PDF coordinates: `[left, bottom, right, top]`. */
export type PdfLinkRect = [number, number, number, number];

/**
 * Add a clickable URI link annotation to a page.
 *
 * `pdf-lib` does not expose a high-level link API, so this writes the
 * annotation dictionary directly. The `PDFString` class is supplied by the
 * caller because `pdf-lib` is an optional peer and must not be imported at
 * runtime by this module.
 *
 * @param page - Target page.
 * @param url - Absolute URL to open.
 * @param rect - Clickable rectangle in PDF coordinates.
 * @param pdfString - The `PDFString` class from the loaded `pdf-lib` module.
 */
export function addLinkAnnotation(
  page: PDFPage,
  url: string,
  rect: PdfLinkRect,
  pdfString: typeof PDFString,
): void {
  const annotation = page.doc.context.obj({
    Type: "Annot",
    Subtype: "Link",
    Rect: rect,
    Border: [0, 0, 0],
    A: {
      Type: "Action",
      S: "URI",
      URI: pdfString.of(url),
    },
  });

  page.node.addAnnot(page.doc.context.register(annotation));
}
