import { useCallback, useSyncExternalStore } from "react"
import { mutationStatus, onMutationStatus } from "../store/mutation-status"
import type { Mutation, MutationStatus } from "../store/types"

const noop = () => {}

/**
 * The status of a mutation of a data writer (host states spec §5.2, §5.3):
 * the React wrapper of `mutationStatus` and `onMutationStatus`. `undefined`
 * for no mutation; throws `DataError` `data.not-a-mutation` for an object no
 * data writer returned.
 */
export function useMutation(
  mutation: Mutation | undefined
): MutationStatus | undefined {
  const subscribe = useCallback(
    (listener: () => void) =>
      mutation === undefined ? noop : onMutationStatus(mutation, listener),
    [mutation]
  )
  const status = () =>
    mutation === undefined ? undefined : mutationStatus(mutation)
  return useSyncExternalStore(subscribe, status, status)
}
