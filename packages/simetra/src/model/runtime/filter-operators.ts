import { NUMERIC_TYPES, type LogicalType } from "../schemas/value-type"
import type { CatalogEntryAttribute } from "./catalog"
import { OPERATOR_REASONS } from "./errors"
import { FILTER_OPERATORS, type FilterOperator } from "./read"

/**
 * The type a condition judges: a logical type, `Raw`, or a platform field —
 * the key, version, parent and line number.
 */
export type FilterFieldType =
  LogicalType | "Raw" | "Key" | "Version" | "Parent" | "LineNumber"

/**
 * A field a condition or a sort names; an array of any type only has `isNull`,
 * and a `Ref` to an enumeration has the order of its values.
 */
export interface FilterField {
  type: FilterFieldType
  array?: boolean
  enumValues?: EnumValues
}

/** The values of an enumeration in the order of the metadata. */
export type EnumValues = NonNullable<CatalogEntryAttribute["enumValues"]>

/**
 * The place of a value of an enumeration in its order, from one; a value the
 * catalog does not know stands after all it knows. The one rule of the order:
 * the SQL builder, the evaluator and the row comparator take it.
 */
export function enumPlace(values: EnumValues, name: unknown): number {
  const at = values.findIndex((value) => value.name === name)
  return (at === -1 ? values.length : at) + 1
}

type OperatorGroup = "text" | "order" | "equality" | "presence"

// `Record`, а не перелік винятків: новий тип без рядка не компілюється.
// Порядок UUID для людини випадковий, а порядку за версією не потребує жоден
// запит, тож вони лише рівність; `Key` і `LineNumber` мають порядок заради
// keyset-умови й рядків ТЧ, `Boolean` — заради сортування списку.
const GROUP_OF: Record<FilterFieldType, OperatorGroup> = {
  String: "text",
  Text: "text",
  Integer: "order",
  SmallInt: "order",
  BigInt: "order",
  Numeric: "order",
  Boolean: "order",
  Date: "order",
  DateTime: "order",
  Key: "order",
  LineNumber: "order",
  Ref: "equality",
  UUID: "equality",
  Version: "equality",
  Parent: "equality",
  Bytes: "presence",
  Json: "presence",
  RichText: "presence",
  Raw: "presence",
}

const EQUALITY: readonly FilterOperator[] = ["eq", "ne", "in", "isNull"]

const GROUP_OPERATORS: Record<OperatorGroup, readonly FilterOperator[]> = {
  text: FILTER_OPERATORS,
  order: [...EQUALITY, "lt", "lte", "gt", "gte"],
  equality: EQUALITY,
  presence: ["isNull"],
}

/**
 * Why `op` does not apply to `field`, as one of {@link OPERATOR_REASONS};
 * `undefined` when it applies. The one table of operators by type: the SQL
 * builder, the evaluator and the screens ask it.
 */
export function filterOperatorRefusal(
  field: FilterField,
  op: FilterOperator
): (typeof OPERATOR_REASONS)[keyof typeof OPERATOR_REASONS] | undefined {
  const group =
    field.array === true
      ? "presence"
      : field.enumValues === undefined
        ? GROUP_OF[field.type]
        : "order"
  if (GROUP_OPERATORS[group].includes(op)) return undefined
  // Групу «наявність» веде її власна підказка: «рівність чи порядок» замість
  // `contains` їй не допоможе.
  if (group === "presence") return OPERATOR_REASONS.onlyIsNull
  return op === "contains" || op === "startsWith"
    ? OPERATOR_REASONS.textOnly
    : OPERATOR_REASONS.equalityOnly
}

/** Whether a condition may apply `op` to `field`. */
export function filterOperatorAllowed(
  field: FilterField,
  op: FilterOperator
): boolean {
  return filterOperatorRefusal(field, op) === undefined
}

/**
 * Why `orderBy` may not name `field`, as one of {@link OPERATOR_REASONS};
 * `undefined` when it may. A field sorts when `lt` applies, since the keyset
 * condition of a page compares by the fields of `orderBy`.
 */
export function fieldOrderRefusal(
  field: FilterField
): ReturnType<typeof filterOperatorRefusal> {
  return filterOperatorRefusal(field, "lt")
}

/** Whether `orderBy` may name `field`: there is no {@link fieldOrderRefusal}. */
export function fieldOrderable(field: FilterField): boolean {
  return fieldOrderRefusal(field) === undefined
}

/** What grouping and summing judge of a catalog attribute. */
type AggregateField = Pick<CatalogEntryAttribute, "type" | "array" | "load">

/**
 * Whether `groupBy` may name `attribute`: a catalog attribute that is not lazy
 * and takes `eq`, so a filter can express every group. The key and the version
 * have no attribute and are refused.
 */
export function attributeGroupable(
  attribute: AggregateField | undefined
): boolean {
  return (
    attribute !== undefined &&
    attribute.load !== "lazy" &&
    filterOperatorAllowed(attribute, "eq")
  )
}

/**
 * Whether `sum` may name `attribute`: a catalog attribute of a numeric type
 * that is neither lazy nor an array.
 */
export function attributeSummable(
  attribute: AggregateField | undefined
): boolean {
  return (
    attribute !== undefined &&
    attribute.load !== "lazy" &&
    attribute.array !== true &&
    (NUMERIC_TYPES as readonly string[]).includes(attribute.type)
  )
}
