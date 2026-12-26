import {
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { DataError, what } from "../errors"
import { runtimeHandleOf } from "../runtime/handle"
import type { RuntimeHolder } from "../runtime/holder"
import type { DataRuntime } from "../runtime/runtime"
import type { CoreSession } from "../store/core"
import type { CloseReason } from "../store/types"

const HolderContext = createContext<RuntimeHolder | undefined>(undefined)

/** Gives the hooks of `children` the runtime of `holder` (`docs/architecture/client-data.md` «Публічний API читання»). */
export function DataRuntimeProvider(props: {
  holder: RuntimeHolder
  children?: ReactNode
}) {
  return createElement(
    HolderContext.Provider,
    { value: props.holder },
    props.children
  )
}

/** What a hook reads from the holder: a live core, or why there is none. */
export type CoreSource =
  | { readonly core: CoreSession }
  | { readonly core: undefined; readonly reason: CloseReason | undefined }

// Рантайм і причина закриття читаються двома окремими підписками на тримач,
// але міняються разом у `replace`: клієнт, що перерендерився між ними, бачить
// обидва вже новими, бо `useSyncExternalStore` перечитує знімки на кожен кадр.
/** The holder of the nearest provider; throws without one. */
export function useHolder(): RuntimeHolder {
  const holder = useContext(HolderContext)
  if (holder === undefined) {
    throw new DataError(
      "data.provider-missing",
      what`A hook of simetra/data/react runs with no DataRuntimeProvider above it`
    )
  }
  return holder
}

/**
 * The runtime the holder of the nearest `DataRuntimeProvider` holds now;
 * `undefined` — none: before a sign-in and after a close. Re-renders when the
 * holder swaps the runtime.
 */
export function useDataRuntime(): DataRuntime | undefined {
  const holder = useHolder()
  return useSyncExternalStore(holder.subscribe, holder.current, holder.current)
}

export function useCoreSource(): CoreSource {
  const holder = useHolder()
  const runtime = useDataRuntime()
  const reason = useSyncExternalStore(
    holder.subscribe,
    holder.closed,
    holder.closed
  )
  return runtime === undefined
    ? { core: undefined, reason }
    : { core: runtimeHandleOf(runtime).core }
}
