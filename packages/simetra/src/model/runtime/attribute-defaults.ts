import { decimalText } from "../schemas/value-type"
import type { CatalogEntryAttribute } from "./catalog"

type Defaulted = Pick<
  CatalogEntryAttribute,
  "name" | "type" | "array" | "pair" | "defaultValue"
>

/**
 * The initial values a client gives new data by the `defaultValue` of its
 * attributes: the literal, or a new empty array or object for `empty`. Each is
 * in the form a write takes: a number of a `Numeric` or `BigInt` attribute is a
 * decimal string. An attribute without a default is absent, also one with
 * `fill`: the client catalog does not carry it, because the database computes
 * it on insert. An array of polymorphic references is absent too: a write takes
 * no value of it, so the database fills it. The header of a new record and a new line of a tabular section
 * take their values by this one rule.
 */
export function attributeDefaults(
  attributes: readonly Defaulted[]
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const { name, type, array, pair, defaultValue } of attributes) {
    // Інакше запис відмовив би через значення, якого людина не чіпала.
    if (array === true && pair !== undefined) continue
    if (defaultValue !== undefined) values[name] = valueOf(type, defaultValue)
  }
  return values
}

function valueOf(
  type: Defaulted["type"],
  value: NonNullable<Defaulted["defaultValue"]>
): unknown {
  if (typeof value === "object") return value.empty === "object" ? {} : []
  // Метадані дозволяють цим типам число JSON, а кодек бере лише рядок.
  return typeof value === "number" && (type === "Numeric" || type === "BigInt")
    ? decimalText(value)
    : value
}
