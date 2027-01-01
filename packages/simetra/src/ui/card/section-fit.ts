import { isNumeric, type FieldColumn } from "../fields"
import { fitColumnWidths, textMeasure } from "../list/column-fit"
import type { ColumnWidths } from "../list/list-choice"

/*
 * Підбір ширини в табличній частині. Тексти беремо з клітинок: усі її рядки
 * стоять у розмітці, а недописане тримає лише саме поле.
 */

const px = (value: string) => Number.parseFloat(value) || 0

const sides = (
  element: Element,
  names: readonly (keyof CSSStyleDeclaration)[]
) => {
  const style = getComputedStyle(element)
  return names.reduce<number>((sum, name) => sum + px(String(style[name])), 0)
}
const padding = (element: Element) =>
  sides(element, ["paddingInlineStart", "paddingInlineEnd"])
const insets = (element: Element) =>
  padding(element) +
  sides(element, ["borderInlineStartWidth", "borderInlineEndWidth"])

/** What the cell of a column shows now, its element and the room beside it. */
function readCell(cell: HTMLElement) {
  const box = cell.querySelector<HTMLElement>(".simetra-card__value") ?? cell
  const control = box.querySelector<HTMLElement>("[data-field]")
  const isSwitch = control?.matches('[type="checkbox"]') === true
  const isInput =
    control instanceof HTMLInputElement ||
    control instanceof HTMLTextAreaElement
  const stretched =
    isInput && !isSwitch
      ? control
      : control?.querySelector<HTMLElement>(".simetra-select__value")
  return {
    element: stretched ?? box,
    text:
      isSwitch || cell.dataset.empty !== undefined
        ? ""
        : isInput
          ? control.value
          : ((stretched ?? box).textContent ?? ""),
    // Поле займає всю клітинку, крім кнопок і відступів навколо тексту.
    room: stretched
      ? cell.offsetWidth - stretched.clientWidth + padding(stretched)
      : insets(cell) + (box === cell ? 0 : insets(box)),
  }
}

/** The width of one column that shows its title and all its lines whole. */
export function fitSectionColumn(
  table: HTMLElement,
  column: FieldColumn,
  /** The place of the column in a row, from zero. */
  at: number,
  title: string
): ColumnWidths | undefined {
  const head = table.querySelector<HTMLElement>(
    `[data-column="${CSS.escape(column.name)}"]`
  )
  if (head === null) return undefined
  const rows = [...table.querySelectorAll<HTMLElement>("tbody > tr")].flatMap(
    (row) => {
      const cell = row.children[at]
      return cell instanceof HTMLElement ? [readCell(cell)] : []
    }
  )
  const mark = head.querySelector<HTMLElement>(".simetra-field__required")
  return fitColumnWidths({
    rows,
    columns: [column],
    // Цифри чисел у таблиці однакової ширини, а полотно цього не знає.
    textOf: ({ text }) =>
      isNumeric(column.attribute) ? text.replace(/\d/g, "0") : text,
    titleOf: () => title,
    measureCell: textMeasure(rows[0]?.element ?? head),
    measureTitle: textMeasure(head),
    // Зайвий піксель — бо ширини елементів округлені.
    extraOf: () => ({
      cell: rows.reduce((most, { room }) => Math.max(most, room), 0) + 1,
      title:
        insets(head) +
        (mark === null
          ? 0
          : mark.offsetWidth + sides(mark, ["marginInlineStart"])) +
        1,
    }),
  })
}
