import { fieldKind } from "simetra/ui/model"
import type { FieldColumn } from "../fields"
import type { ColumnWidths } from "./list-choice"
import { LIST_EDGE, firstWidth } from "./table-look"

// Ширину задає тип значення, а не місце в списку: дата й число видні цілком, а
// багато колонок гортаються вбік, а не стискаються. Числа — лише в темі.
const WIDTHS = {
  text: "var(--spacing-column-text)",
  longText: "var(--spacing-column-text)",
  integer: "var(--spacing-column-number)",
  decimal: "var(--spacing-column-number)",
  boolean: "var(--spacing-column-flag)",
  date: "var(--spacing-column-date)",
  dateTime: "var(--spacing-column-moment)",
  enum: "var(--spacing-column-choice)",
  object: "var(--spacing-column-text)",
  uuid: "var(--spacing-column-text)",
  unsupported: "var(--spacing-column-text)",
} satisfies Record<ReturnType<typeof fieldKind>, string>

/** The CSS variable that holds the width of the column of this name. */
// Шлях має `/`, `#` і крапку, а вони ламають ім'я змінної. Код стоїть між двома
// `_`, і саме `_` теж кодується: інакше дві колонки могли б мати одну змінну.
export const columnVariable = (name: string): string =>
  `--column-width-${name.replace(
    /[^A-Za-z0-9-]/gu,
    (sign) => `_${sign.codePointAt(0)!.toString(16)}_`
  )}`

const LEAD_WIDTH = "var(--spacing-column-lead)"

/** What a table says of its usual widths. */
export interface UsualWidths {
  /** The names of the columns with an editor. */
  edited?: ReadonlySet<string>
  /** The usual width of a lead column of text or a reference, a CSS length. */
  leadWidth?: string
  /** The usual width of a column of numbers, a CSS length. */
  numberWidth?: string
}

/** Ширина колонки, яку людина не міняла: токен за типом значення. */
function usualWidth(
  { name, attribute }: FieldColumn,
  isLead: boolean,
  { edited, leadWidth = LEAD_WIDTH, numberWidth }: UsualWidths = {}
): string {
  // Пара «тип і ключ» каже вид запису й номер: вужча обрізала б саме номер.
  if (attribute.pair !== undefined) return "var(--spacing-column-record)"
  const kind = fieldKind(attribute)
  const usual = WIDTHS[kind]
  // Дату видно цілою й у полі: кнопка календаря стоїть у ньому поруч.
  if (edited?.has(name) === true && (kind === "date" || kind === "dateTime"))
    return `calc(${usual} + var(--spacing-column-editor))`
  if (usual === WIDTHS.decimal) return numberWidth ?? usual
  // Головна колонка називає запис текстом чи посиланням, а сама не тягнеться:
  // 200 px обрізали б назву поруч із порожнім кінцем рядка.
  return isLead && usual === WIDTHS.text ? leadWidth : usual
}

/**
 * The variables of the element that holds the widths of a table (the grid of a
 * list, the `colgroup` of a section): the width the person set, else the usual
 * one of the column.
 */
export function columnVariables(
  columns: readonly FieldColumn[],
  widths: ColumnWidths,
  lead?: FieldColumn,
  usual?: UsualWidths
): Record<string, string> {
  return Object.fromEntries(
    columns.map((column) => {
      const { id } = column.attribute
      const set = id === undefined ? undefined : widths[id]
      return [
        columnVariable(column.name),
        set === undefined
          ? usualWidth(column, column === lead, usual)
          : `${set}px`,
      ]
    })
  )
}

/**
 * The width of a column, a CSS length: its variable, and the usual width where
 * no element holds it.
 */
export const columnWidth = (column: FieldColumn, isLead = false): string =>
  `var(${columnVariable(column.name)}, ${usualWidth(column, isLead)})`

/** {@link columnWidth} of a cell of a list: the first column has a limit. */
export const cellWidth = (
  column: FieldColumn,
  isLead: boolean,
  isFirst: boolean
): string => {
  const width = columnWidth(column, isLead)
  return isFirst ? firstWidth(width, LIST_EDGE) : width
}

/** The width of a row with these columns and, with `hasEnd`, its last cell. */
export const rowWidth = (
  columns: readonly FieldColumn[],
  hasEnd: boolean,
  lead?: FieldColumn
): string =>
  `calc(${[
    ...columns.map((column, at) =>
      cellWidth(column, column === lead, at === 0)
    ),
    ...(hasEnd ? ["var(--spacing-state)"] : []),
    `${hasEnd ? columns.length : Math.max(columns.length - 1, 0)} * var(--spacing-column-gap)`,
    "2 * var(--spacing-page-x)",
  ].join(" + ")})`
