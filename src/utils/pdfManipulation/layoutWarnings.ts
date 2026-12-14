import type { PdfLayoutWarning } from "./types";

export type MeasuredBoxKind =
  "text" | "image" | "rectangle-border" | "rectangle-fill" | "code-background";

/** A measured box used for overlap and bounds checks. */
export interface MeasuredTextBox {
  page: number;
  text: string;
  left: number;
  right: number;
  baseline: number;
  top: number;
  bottom: number;
  /** What produced the box; omitted means a text line. */
  kind?: MeasuredBoxKind;
  order?: number;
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
 * Measure a non-text drawing (an image, a rectangle fill or border, or a code
 * block panel) for overlap and bounds checks.
 *
 * These bounds are exact rather than glyph approximations. They have no
 * baseline, so `baseline` is the bottom edge and is only used as the reported
 * warning position.
 *
 * @param page - 1-based page number.
 * @param label - Text shown in the warning (`first` or `second`).
 * @param kind - What produced the box.
 * @param left - Left edge in points.
 * @param bottom - Bottom edge in points.
 * @param right - Right edge in points.
 * @param top - Top edge in points.
 */
export function measureBoundsBox(
  page: number,
  label: string,
  kind: "image" | "rectangle-border" | "rectangle-fill" | "code-background",
  left: number,
  bottom: number,
  right: number,
  top: number,
): MeasuredTextBox {
  return {
    page,
    text: label,
    kind,
    left,
    right,
    baseline: bottom,
    top,
    bottom,
  };
}

/** True when `inner` sits inside `outer` (with a half-point tolerance). */
function contains(outer: MeasuredTextBox, inner: MeasuredTextBox): boolean {
  return (
    inner.left >= outer.left - 0.5 &&
    inner.right <= outer.right + 0.5 &&
    inner.bottom >= outer.bottom - 0.5 &&
    inner.top <= outer.top + 0.5
  );
}

/**
 * Find boxes that overlap on the same page.
 *
 * Boxes on different pages never conflict. Boxes from the same drawing item (a
 * code panel and its lines, a rectangle fill and its border, the cells of one
 * table) never warn against each other. A filled rectangle drawn before
 * another box and fully containing it is treated as a background; a partial
 * overlap, or a fill drawn later, warns. A code panel is measured as a box too,
 * so text that runs under or over it warns even when it misses the code lines.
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

        if (
          first.order !== undefined &&
          second.order !== undefined &&
          first.order === second.order
        ) {
          continue;
        }

        const horizontal =
          Math.min(first.right, second.right) -
          Math.max(first.left, second.left);
        const vertical =
          Math.min(first.top, second.top) -
          Math.max(first.bottom, second.bottom);

        if (horizontal <= 0.5 || vertical <= 0.5) continue;

        const firstFill = first.kind === "rectangle-fill";
        const secondFill = second.kind === "rectangle-fill";

        if (firstFill || secondFill) {
          const fill = firstFill ? first : second;
          const other = firstFill ? second : first;

   
          if (other.kind === "rectangle-fill") continue;
    
          if ((fill.order ?? 0) < (other.order ?? 0) && contains(fill, other)) {
            continue;
          }
        }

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

  return warnings;
}

/** The visible page rectangle used for bounds checks. */
export interface PageSize {
  width: number;
  height: number;
}

/**
 * Find boxes that were drawn outside the page.
 *
 * A line can be complete in the PDF content stream, and still invisible in a
 * viewer, when it is positioned past an edge. This is what makes clipped code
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

    const subject =
      box.kind === "image"
        ? "Image"
        : box.kind === "rectangle-border"
          ? "Rectangle border"
          : box.kind === "rectangle-fill"
            ? "Rectangle"
            : box.kind === "code-background"
              ? "Code block"
              : "Text";

    warnings.push({
      page: box.page,
      kind: "out-of-bounds",
      first: box.text,
      second: "",
      x: box.left,
      y: box.baseline,
      message: `${subject} extends past the ${edges.join(" and ")} page edge.`,
    });
  }

  return warnings;
}
