import { useCan, type CanAnswer } from "simetra/data/react"
import type { CatalogEntry, CatalogOperationFacts } from "simetra/model"

/**
 * Whether the user may run a standard command of the object: `useCan` for the
 * right the catalog names. The right is not always the name of the command: a
 * catalog of rights takes `administerRights` for all of them. `scope` —
 * `undefined` leaves the scope out of the question, `null` says none is chosen.
 */
export function useOperationRight(
  entry: CatalogEntry,
  operation: keyof CatalogOperationFacts,
  scope: string | null | undefined
): CanAnswer {
  return useCan(
    entry.operationFacts?.[operation]?.right ?? operation,
    `${entry.kind}.${entry.name}`,
    scope === undefined ? {} : { scope }
  )
}
