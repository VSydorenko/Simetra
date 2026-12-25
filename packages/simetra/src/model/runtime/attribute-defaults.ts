import type { CatalogEntryAttribute } from "./catalog"

/**
 * The initial values a client gives new data by the `defaultValue` of its
 * attributes: the literal, or a new empty array or object for `empty`. An
 * attribute without one is absent, also one with `fill`: the client catalog
 * does not carry it, because the database computes it on insert. The header of
 * a new record and a new line of a tabular section take their values by this
 * one rule.
 */
export function attributeDefaults(
  attributes: readonly Pick<CatalogEntryAttribute, "name" | "defaultValue">[]
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const { name, defaultValue: value } of attributes) {
    if (value === undefined) continue
    values[name] =
      typeof value !== "object" ? value : value.empty === "object" ? {} : []
  }
  return values
}
