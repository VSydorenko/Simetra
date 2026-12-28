import { fieldKind } from "simetra/ui/model"
import type { FieldColumn } from "../fields"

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

/** The least width of a column, a CSS length. */
export const columnWidth = ({ attribute }: FieldColumn): string =>
  // Пара «тип і ключ» каже вид запису й номер: вужча обрізала б саме номер.
  attribute.pair === undefined
    ? WIDTHS[fieldKind(attribute)]
    : "var(--spacing-column-record)"

/** The least width of a row with these columns and, with `hasEnd`, its last cell. */
export const rowWidth = (
  columns: readonly FieldColumn[],
  hasEnd: boolean
): string =>
  `calc(${[
    ...columns.map(columnWidth),
    ...(hasEnd ? ["var(--spacing-state)"] : []),
    `${hasEnd ? columns.length : Math.max(columns.length - 1, 0)} * var(--spacing-column-gap)`,
    "2 * var(--spacing-page-x)",
  ].join(" + ")})`
