import { useEffect, useMemo } from "react"
import { useResult, type UseResultResult } from "simetra/data/react"
import type { UseResultInput } from "simetra/data/react"
import {
  isPlainObject,
  keyColumnAttribute,
  type CatalogEntryRegister,
} from "simetra/model"

type Row = UseResultResult["rows"][number]

/**
 * Запис за повним ключем: носій скоупу, виміри й період. `key` рядка не
 * годиться: у зрізі період до ключа не входить.
 */
const recordKey = (names: readonly string[], { values }: Row): string =>
  JSON.stringify(
    names.map((name) => {
      const value = values[name]
      return isPlainObject(value) ? [value.type, value.id] : (value ?? null)
    })
  )

/**
 * Which records of `view` are in force by `query`, the slice of the same pinned
 * records. A slice that is not whole, not here yet or failed marks nothing: a
 * record without the mark would then be told to be out of force.
 */
export function useInForce(
  register: CatalogEntryRegister,
  view: UseResultResult,
  query: UseResultInput["query"],
  /** Another one reads `view` again, so the slice is read again with it. */
  contentKey: string
): (row: Row) => boolean {
  const slice = useResult({ query })
  // Утриманий вигляд віддав би чинне за попереднім відвіданням картки, а після
  // нового відбору чи порядку — старе поруч зі щойно прочитаними записами.
  useEffect(() => {
    if (slice.status !== "loading") slice.refresh()
  }, [contentKey])
  // Обидва вигляди перечитує той самий сигнал: доки йдуть обидва, показане —
  // з однієї миті.
  const isWhole =
    (slice.status === "ready" ||
      (slice.status === "refreshing" && view.status === "refreshing")) &&
    slice.error === undefined &&
    !(slice.isStale || slice.hasMore || slice.atLimit)
  // Ключ каталогу називає колонки бази, а рядок — поля; пара займає дві колонки.
  const names = useMemo(() => {
    const table = register.records
    return table?.key.map(
      (column) => keyColumnAttribute(table.columns, column)!.name
    )
  }, [register])
  return useMemo(() => {
    if (!isWhole || names === undefined) return (): boolean => false
    const keys = new Set(slice.rows.map((row) => recordKey(names, row)))
    return (row: Row) => keys.has(recordKey(names, row))
  }, [isWhole, names, slice.rows])
}
