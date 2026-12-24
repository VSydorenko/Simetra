import { useCallback, useSyncExternalStore } from "react"
import { useHolder } from "./provider"

/**
 * `DataRuntime.liveUpdatesLost` of the current runtime; re-renders only when it
 * changes. `false` without a live runtime, on the server and in the hydration
 * frame. It does not say whether the signal service is configured at all:
 * without one the answer is `false` too.
 */
export function useLiveUpdatesLost(): boolean {
  const holder = useHolder()
  const runtime = useSyncExternalStore(
    holder.subscribe,
    holder.current,
    holder.current
  )
  const subscribe = useCallback(
    (listener: () => void) =>
      runtime === undefined ? () => {} : runtime.onLiveUpdatesChange(listener),
    [runtime]
  )
  return useSyncExternalStore(
    subscribe,
    () => runtime?.liveUpdatesLost ?? false,
    () => false
  )
}
