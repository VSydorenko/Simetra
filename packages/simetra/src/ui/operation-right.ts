import { useCan, useCanEach, type CanAnswer } from "simetra/data/react"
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
    rightOf(entry, operation),
    `${entry.kind}.${entry.name}`,
    scope === undefined ? {} : { scope }
  )
}

const rightOf = (entry: CatalogEntry, operation: keyof CatalogOperationFacts) =>
  entry.operationFacts?.[operation]?.right ?? operation

/** {@link useOperationRight} of every target, in their order. */
export function useOperationRightEach(
  operation: keyof CatalogOperationFacts,
  targets: readonly {
    readonly entry: CatalogEntry
    readonly scope: string | null | undefined
  }[]
): readonly CanAnswer[] {
  return useCanEach(
    operation,
    targets.map(({ entry, scope }) => ({
      object: `${entry.kind}.${entry.name}`,
      action: rightOf(entry, operation),
      ...(scope === undefined ? {} : { scope }),
    }))
  )
}
