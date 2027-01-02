import type { CatalogEntry, CatalogEntryAttribute } from "./catalog"
import { fieldKind, type FieldKind } from "./field-kind"
import { filterOperatorAllowed } from "./filter-operators"
import type { CatalogIndex } from "./mapping"
import type { FilterOperator } from "./read"

/*
 * Які умови відбору бере реквізит і чи вибирають ціль посилання. Живе в T0, а не
 * в інтерфейсі: вид зберігає схема вибору людини, а оголошене судить компілятор.
 */

/** The kinds of condition a person can put on a field. */
export const CONDITION_KINDS = [
  "contains",
  "starts",
  "eq",
  "in",
  "except",
  "range",
  "empty",
] as const

/** One of {@link CONDITION_KINDS}. */
export type ConditionKind = (typeof CONDITION_KINDS)[number]

const NEEDS: Record<ConditionKind, readonly FilterOperator[]> = {
  contains: ["contains"],
  starts: ["startsWith"],
  eq: ["eq"],
  in: ["in"],
  except: ["in", "isNull"],
  range: ["gte", "lte"],
  empty: ["isNull"],
}

/** Види умови, які мають сенс для поля; дозвіл дає таблиця операторів T0. */
const SUITED: Partial<Record<FieldKind, readonly ConditionKind[]>> = {
  text: ["contains", "starts", "eq"],
  longText: ["contains", "starts", "eq"],
  integer: ["range", "eq"],
  decimal: ["range", "eq"],
  date: ["range", "eq"],
  dateTime: ["range"],
  boolean: ["eq"],
  enum: ["in", "except"],
  object: ["in", "except"],
}

/** The kinds of condition a column takes, the usual one first. */
export function conditionKinds(
  attribute: CatalogEntryAttribute
): ConditionKind[] {
  const kinds: ConditionKind[] = [
    ...(SUITED[fieldKind(attribute)] ?? []),
    ...(attribute.notNull === true ? [] : ["empty" as const]),
  ]
  return kinds.filter((kind) =>
    NEEDS[kind].every((op) => filterOperatorAllowed(attribute, op))
  )
}

/** The attribute whose value names a row of `target`; `undefined` — none. */
export const presentationOf = (
  target: CatalogEntry
): CatalogEntryAttribute | undefined =>
  target.attributes.find((a) => a.name === target.presentation?.attribute)

/**
 * The target of a reference that can be picked by typing; `undefined` when the
 * field only shows it: a reference without a single object target, a target
 * outside the catalog or one without a text presentation.
 */
export function pickableTarget(
  attribute: CatalogEntryAttribute,
  catalog: Pick<CatalogIndex, "byId">
): CatalogEntry | undefined {
  if (attribute.ref === undefined) return undefined
  const target = catalog.byId.get(attribute.ref.object)
  return target !== undefined && foundByTyping(target) ? target : undefined
}

/** Whether the rows of `target` have a name that can be searched by a text. */
export function foundByTyping(target: CatalogEntry): boolean {
  const shown = presentationOf(target)
  return (
    shown !== undefined &&
    shown.load !== "lazy" &&
    filterOperatorAllowed(shown, "startsWith")
  )
}
