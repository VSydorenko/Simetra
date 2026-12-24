import { useMemo, useSyncExternalStore } from "react"
import type { CoreSession } from "../store/core"
import type { ViewHandle, ViewSnapshot, ViewSpec } from "../store/types"
import { combineViews, noViews } from "../views"
import type { CoreSource } from "./provider"

/**
 * Reads the views `specs` of the core as one snapshot array. A synchronous
 * refusal of a spec (a caller-error `DataError`; for a refused filter or order,
 * `CommandFailure` `command.invalid`) is thrown while rendering, to
 * the error boundary (`docs/architecture/client-data.md` «Публічний API читання»).
 */
export function useViews(
  source: CoreSource,
  specs: (core: CoreSession) => readonly ViewSpec[],
  specKey: string
): { snapshots: readonly ViewSnapshot[]; handles: readonly ViewHandle[] } {
  const { core } = source
  const reason = core === undefined ? source.reason : undefined
  const store = useMemo(
    // Хендл ядра мемоізований за формою, тож повторне створення сховища
    // (StrictMode, відкинутий `useMemo`) нового вигляду й запиту не дає.
    () =>
      core === undefined
        ? noViews(reason)
        : combineViews(specs(core).map((s) => core.view(s))),
    // `specs` залежить лише від `specKey`: він і є канонічним образом входу.
    [core, reason, specKey]
  )
  const snapshots = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  )
  return { snapshots, handles: store.handles }
}
