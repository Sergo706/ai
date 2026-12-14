import type { PdfLayoutWarning } from "./types";

/** A measured text box used only for overlap detection. */
export interface MeasuredTextBox {
  page: number;
  text: string;
  left: number;
  right: number;
  baseline: number;
  top: number;
  bottom: number;
}

/**
 * Measure a drawn text line.
 *
 * The ascent and descent are approximations of the DejaVu metrics; they are
 * only used to decide whether two boxes overlap, not to position text.
 */
export function measureTextBox(
  page: number,
  text: string,
  x: number,
  baseline: number,
  width: number,
  size: number,
): MeasuredTextBox {
  return {
    page,
    text,
    left: x,
    right: x + width,
    baseline,
    top: baseline + size * 0.75,
    bottom: baseline - size * 0.25,
  };
}

/**
 * Find text boxes that overlap on the same page.
 *
 * Boxes on different pages never conflict. A tiny tolerance keeps letters
 * that merely touch from being reported as an overlap.
 */
export function findLayoutWarnings(
  boxes: readonly MeasuredTextBox[],
): PdfLayoutWarning[] {
  const warnings: PdfLayoutWarning[] = [];
  const byPage = new Map<number, MeasuredTextBox[]>();

  for (const box of boxes) {
    const page = byPage.get(box.page);
    if (page) page.push(box);
    else byPage.set(box.page, [box]);
  }

  for (const [page, pageBoxes] of byPage) {
    for (let i = 0; i < pageBoxes.length; i += 1) {
      for (let j = i + 1; j < pageBoxes.length; j += 1) {
        const first = pageBoxes[i];
        const second = pageBoxes[j];
        const horizontal =
          Math.min(first.right, second.right) -
          Math.max(first.left, second.left);
        const vertical =
          Math.min(first.top, second.top) -
          Math.max(first.bottom, second.bottom);

        if (horizontal > 0.5 && vertical > 0.5) {
          warnings.push({
            page,
            first: first.text,
            second: second.text,
            x: Math.max(first.left, second.left),
            y: first.baseline,
          });
        }
      }
    }
  }

  return warnings;
}

/** The visible page rectangle used for bounds checks. */
export interface PageSize {
  width: number;
  height: number;
}

/**
 * Find text lines that were drawn outside the page.
 *
 * A text line can be complete in the PDF content stream, and still invisible in
 * a viewer, when it is positioned past an edge. This is what makes clipped code
 * blocks slip through an overlap-only check: the line itself collides with
 * nothing, but it sits outside the page or outside its background rectangle.
 */
export function findBoundsWarnings(
  boxes: readonly MeasuredTextBox[],
  pageSizes: ReadonlyMap<number, PageSize>,
): PdfLayoutWarning[] {
  const warnings: PdfLayoutWarning[] = [];

  for (const box of boxes) {
    const size = pageSizes.get(box.page);
    if (!size) continue;

    const edges: string[] = [];
    if (box.left < 0) edges.push("left");
    if (box.right > size.width) edges.push("right");
    if (box.bottom < 0) edges.push("bottom");
    if (box.top > size.height) edges.push("top");
    if (edges.length === 0) continue;

    warnings.push({
      page: box.page,
      kind: "out-of-bounds",
      first: box.text,
      second: "",
      x: box.left,
      y: box.baseline,
      message: `Text extends past the ${edges.join(" and ")} page edge.`,
    });
  }

  return warnings;
}
