import { COLUMN_WIDTH_MIN } from "simetra/model"
import type { FieldColumn } from "../fields"
import type { ColumnWidths } from "./list-choice"

/*
 * Підбір міряє тексти всіх завантажених рядків полотном, а не DOM:
 * віртуалізація тримає в розмітці лише вікно.
 */

/** Довший за це текст обрізається: одна колонка не займає весь екран. */
const FIT_MAX = 640
/** Крапка тону перед словом переліку з відступом (`.simetra-mark::before`). */
export const TONE_DOT = 14

/** The width in px of a line of text in one font. */
export type TextMeasure = (text: string) => number

/**
 * A measure in the font of `element`; `undefined` — there is no canvas to
 * measure with.
 */
export function textMeasure(element: Element): TextMeasure | undefined {
  const context = element.ownerDocument.createElement("canvas").getContext("2d")
  if (context === null) return undefined
  // Скорочення `font` деякі браузери в обчисленому стилі лишають порожнім.
  const { fontStyle, fontWeight, fontSize, fontFamily } =
    getComputedStyle(element)
  context.font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`
  return (text) => context.measureText(text).width
}

export interface FitColumns<R> {
  /** Every loaded row, not only the rendered ones. */
  rows: readonly R[]
  columns: readonly FieldColumn[]
  /** What the cell shows. */
  textOf(row: R, column: FieldColumn): string
  /** What the header shows. */
  titleOf(column: FieldColumn): string
  /** In the font of a cell. */
  measureCell: TextMeasure | undefined
  /** In the font of a header cell. */
  measureTitle: TextMeasure | undefined
  /**
   * What stands beside the text, px: paddings, the sort arrow, the signs of a
   * record. The dot of an enumeration with tones is counted already.
   */
  extraOf?(column: FieldColumn): { cell?: number; title?: number }
}

// Клітинка — один рядок: переноси вона показує одним пробілом. Нерозривні
// пробіли чисел лишаються, тож не `\s`.
const oneLine = (text: string) => text.replace(/[ \t\r\n\f]+/g, " ")

/**
 * The widths that show the columns whole, px by attribute id, within the limits
 * of a column and 640; `undefined` — nothing can be measured.
 */
export function fitColumnWidths<R>(
  input: FitColumns<R>
): ColumnWidths | undefined {
  const { rows, textOf, measureCell, measureTitle } = input
  if (measureCell === undefined || measureTitle === undefined) return undefined
  return Object.fromEntries(
    input.columns.flatMap((column) => {
      const { id, enumValues } = column.attribute
      if (id === undefined) return []
      const extra = input.extraOf?.(column)
      const widest = rows.reduce(
        (most, row) =>
          Math.max(most, measureCell(oneLine(textOf(row, column)))),
        0
      )
      const dot = enumValues?.some(({ tone }) => tone !== undefined)
        ? TONE_DOT
        : 0
      const width = Math.max(
        widest + dot + (extra?.cell ?? 0),
        measureTitle(input.titleOf(column)) + (extra?.title ?? 0)
      )
      return [
        [id, Math.min(FIT_MAX, Math.max(COLUMN_WIDTH_MIN, Math.ceil(width)))],
      ]
    })
  )
}
