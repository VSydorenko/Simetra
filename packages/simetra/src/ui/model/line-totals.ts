import { isUnknownValue } from "simetra/data"
import {
  encodeItemValue,
  sumDecimals,
  type CatalogEntryAttribute,
} from "simetra/model"
import type { FormSection } from "./form-controller"

/*
 * Підсумок колонки під рядками документа. Людина йому вірить, тож клітинка,
 * якої не порахувати, забирає суму всієї колонки: неповне число виглядало б
 * правильним.
 */

/**
 * Why a column has no sum, the first that applies to any of its cells:
 * `refused` — the input of a cell is refused, the person has not finished it;
 * `unreadable` — a cell without a refusal holds no number of the attribute, as
 * `NaN` of the database; `unknownValue` — this version of the application does
 * not know the value of a cell, only a reload of the page shows it.
 */
export type NoTotalReason = "refused" | "unreadable" | "unknownValue"

/** The total of one column. */
export type LineTotal = { readonly attribute: CatalogEntryAttribute } & (
  | {
      /** The exact sum as decimal text; `numberText` writes it for a person. */
      readonly sum: string
      readonly unknown?: undefined
    }
  | { readonly sum?: undefined; readonly unknown: NoTotalReason }
)

// Першою йде причина, яку людина усуне сама, просто в клітинці.
const REASONS: readonly NoTotalReason[] = [
  "refused",
  "unreadable",
  "unknownValue",
]

type Cell = { readonly number: number | string } | NoTotalReason | "empty"

function cellOf(
  attribute: CatalogEntryAttribute,
  { key, values }: FormSection["lines"][number],
  errors: FormSection["lineErrors"]
): Cell {
  const { name } = attribute
  // Лише власні поля: ім'я реквізиту може збігтися з полем прототипу.
  // Відмова — перша: з нею клітинка тримає введене, хоч би що там лежало.
  if (Object.hasOwn(errors, key) && Object.hasOwn(errors[key]!, name))
    return "refused"
  if (isUnknownValue(values, name)) return "unknownValue"
  const value = Object.hasOwn(values, name) ? values[name] : null
  if (value === null) return "empty"
  // Читає кодек: те, чого не прийняв би запис, — не число колонки. Він же не
  // дає взяти `number` понад 2^53, у якого цифри вже загублено.
  const encoded = encodeItemValue(attribute, value, name, "structural")
  return "error" in encoded
    ? "unreadable"
    : { number: encoded.value as number | string }
}

/**
 * The totals under the lines of a tabular section: one for every attribute of
 * `columns` marked `total`, in their order; none marked — an empty list. Give
 * the columns the form shows. Counts the lines the section shows, so a removed
 * line is out; an empty cell adds nothing, and without lines the sum is `"0"`.
 */
export function lineTotals(
  { lines, lineErrors }: Pick<FormSection, "lines" | "lineErrors">,
  columns: readonly CatalogEntryAttribute[]
): readonly LineTotal[] {
  return columns
    .filter((attribute) => attribute.total === true)
    .map((attribute): LineTotal => {
      const cells = lines.map((line) => cellOf(attribute, line, lineErrors))
      const unknown = REASONS.find((reason) => cells.includes(reason))
      if (unknown !== undefined) return { attribute, unknown }
      const sum = sumDecimals(
        cells.flatMap((cell) => (typeof cell === "object" ? [cell.number] : []))
      )
      return sum === undefined
        ? { attribute, unknown: "unreadable" }
        : { attribute, sum }
    })
}
