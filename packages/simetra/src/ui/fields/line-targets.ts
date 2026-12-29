import { useCanEach, useTargetStates } from "simetra/data/react"
import { useCatalogIndex } from "../catalog"
import { isObjectRef, type FieldColumn } from "./columns"
import { titleOf, valuesOf } from "../record-title"
import type { HostTarget } from "./ref-label"

const DENIED: HostTarget = { state: "denied" }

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
  const input = columns.flatMap((column) => {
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
  const stateOf = useTargetStates(input)
  // Читання права не чекає; право лише каже, чому рядка немає.
  const rights = useCanEach("read", input)
  const denied = new Set(
    input.flatMap(({ object }, i) => (rights[i] === "denied" ? [object] : []))
  )
  return (column, values) => {
    const object = objectOf(column)
    const key = keyOf(values[column.name])
    if (object === undefined || key === undefined) return undefined
    if (denied.has(object)) return DENIED
    const state = stateOf(object, key)
    // Колонки цього читання не названо: про ціль тут ніхто нічого не знає.
    if (state === undefined) return undefined
    // Прочитаний рядок віддаємо як є, решту — станом: `null` сказав би полю
    // читати ціль самому.
    return valuesOf(state.row) === undefined
      ? titleOf(state, catalog.byRef.get(object)!, () => undefined)
      : state.row
  }
}
