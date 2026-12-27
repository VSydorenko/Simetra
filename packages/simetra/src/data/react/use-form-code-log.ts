import { useSyncExternalStore } from "react"
import { runtimeHandleOf } from "../runtime/handle"
import type { FormCodeFailure } from "../store/types"
import { useHolder } from "./provider"

const closed = () => {}

/**
 * Writes a failure of the form code of an object into the `log` of the runtime
 * the provider's holder holds, as a `form-handler-failed` entry. The function is
 * the same one while the runtime is; without a runtime it writes nothing.
 */
export function useFormCodeLog(): (failure: FormCodeFailure) => void {
  const holder = useHolder()
  const runtime = useSyncExternalStore(
    holder.subscribe,
    holder.current,
    holder.current
  )
  return runtime === undefined ? closed : runtimeHandleOf(runtime).logFormCode
}
