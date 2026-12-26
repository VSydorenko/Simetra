import { useTargets, type RowView } from "simetra/data/react"
import { useCatalogIndex } from "../catalog"
import { isObjectRef, type FieldColumn } from "./columns"
import type { HostTarget } from "./ref-label"

/**
 * The targets of the references in the rows of a table, read by the table: a
 * cell that reads its own would hold a view of the core each, and those are
 * limited. The lines of a section and the columns of a list that its `include`
 * leaves out take them here.
 */
export function useLineTargets(
  columns: readonly FieldColumn[],
  lines: readonly { readonly values: Readonly<Record<string, unknown>> }[]
): (
  column: FieldColumn,
  values: Readonly<Record<string, unknown>>
) => HostTarget | undefined {
  const catalog = useCatalogIndex()
  /** Об'єкт-ціль; `undefined` — читати нічого: показ від цілі не залежить. */
  const objectOf = ({ attribute }: FieldColumn): string | undefined => {
    if (!isObjectRef(attribute)) return undefined
    const entry = catalog.byId.get(attribute.ref!.object)
    return entry?.presentation === undefined
      ? undefined
      : `${entry.kind}.${entry.name}`
  }
  const keyOf = (value: unknown) =>
    typeof value === "string" && value !== "" ? value : undefined
  const targetOf = useTargets(
    columns.flatMap((column) => {
      const object = objectOf(column)
      return object === undefined
        ? []
        : [
            {
              object,
              keys: lines.flatMap(
                ({ values }) => keyOf(values[column.name]) ?? []
              ),
            },
          ]
    })
  )
  return (column, values) => {
    const object = objectOf(column)
    const key = keyOf(values[column.name])
    if (object === undefined || key === undefined) return undefined
    const row: RowView | null | "reading" = targetOf(object, key)
    // `null` сказав би полю читати ціль самому.
    return row ?? "absent"
  }
}
