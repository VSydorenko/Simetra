import { createElement, type ReactElement } from "react"

/*
 * Знаки, яких немає в Lucide: у тій самій сітці й тією самою лінією. Малюнок —
 * погоджений макет вікна налаштувань.
 */

const glyph = (...lines: readonly string[]) =>
  function Glyph(props: { size?: number | string }): ReactElement {
    const { size = "1em" } = props
    return createElement(
      "svg",
      {
        ...{ width: size, height: size, viewBox: "0 0 24 24" },
        ...{ fill: "none", stroke: "currentColor", strokeWidth: 2 },
        ...{ strokeLinecap: "round", strokeLinejoin: "round" },
        "aria-hidden": true,
      },
      createElement("path", { d: lines.join("") })
    )
  }

const box = (x: number, y: number, width: number, height: number) =>
  `M${x} ${y}h${width}v${height}h-${width}z`

/** Порожній рядок стає над тим, що є. */
export const AddAbove = glyph("M12 2v8", "M8 6h8", box(4, 15, 16, 6))
/** Нижнє праворуч іде вгору ліворуч. */
export const SwapUp = glyph(
  ...[box(3, 3, 5, 5), box(16, 16, 5, 5)],
  "M18.5 12.5V9a3 3 0 0 0-3-3H11.5",
  "M14 3l-3 3 3 3"
)
/** Верхнє ліворуч іде вниз праворуч. */
export const SwapDown = glyph(
  ...[box(3, 3, 5, 5), box(16, 16, 5, 5)],
  "M5.5 11.5V15a3 3 0 0 0 3 3h4",
  "M10 15l3 3-3 3"
)
/** Поле, за яким розкладено числа: сходинки. */
export const FieldSteps = glyph(
  ...["M8 6h13", "M12 12h9", "M16 18h5"],
  ...["M3 6h1", "M7 12h1", "M11 18h1"]
)
