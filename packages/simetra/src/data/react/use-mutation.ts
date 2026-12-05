import { useCallback, useSyncExternalStore } from "react"
import { statusSourceOf } from "../store/mutation-status"
import type { Mutation, MutationStatus } from "../store/types"

const noop = () => {}
const unsubscribed = () => noop

/**
 * The status of a mutation of a data writer, read only from the journal of
 * its core (P4-B spec §6.5 «Стан мутації для хоста»): `queued`, `pending`,
 * `failed`, `conflict`, `unknown` with the actions of the state, or
 * `settled` with the result. A refusal before the journal (a closed runtime,
 * `data.journal-full`) has the same form, so a host keeps a reference to the
 * mutation and no state of its own. `undefined` for no mutation; throws
 * `TypeError` for an object no data writer made.
 */
export function useMutation(
  mutation: Mutation | undefined
): MutationStatus | undefined {
  const source = mutation === undefined ? undefined : statusSourceOf(mutation)
  if (mutation !== undefined && source === undefined)
    throw new TypeError("useMutation: not a mutation of a data writer")
  const subscribe = useCallback(
    (listener: () => void) =>
      source === undefined ? unsubscribed() : source.subscribe(listener),
    [source]
  )
  const status = () => source?.status()
  return useSyncExternalStore(subscribe, status, status)
}
