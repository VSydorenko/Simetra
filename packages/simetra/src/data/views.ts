import type { CloseReason, ViewHandle, ViewSnapshot } from "./store/types"

/** One or several views read as one snapshot, without React. */
export interface ViewsStore {
  subscribe(listener: () => void): () => void
  /** The same array while no view changed. */
  getSnapshot(): readonly ViewSnapshot[]
  readonly handles: readonly ViewHandle[]
}

const LOADING: ViewSnapshot = {
  status: "loading",
  rows: [],
  hasNewRows: false,
  needsRefresh: false,
}

// Знімок «сесії немає» — один на причину: незмінна посилка, інакше
// `useSyncExternalStore` зациклився б на кожному кадрі.
const NOT_YET: readonly ViewSnapshot[] = [LOADING]
const closedSnapshots = new Map<CloseReason, readonly ViewSnapshot[]>()
function closedSnapshot(
  reason: CloseReason | undefined
): readonly ViewSnapshot[] {
  if (reason === undefined) return NOT_YET
  let snapshot = closedSnapshots.get(reason)
  if (snapshot === undefined) {
    snapshot = [{ ...LOADING, status: "purged", reason }]
    closedSnapshots.set(reason, snapshot)
  }
  return snapshot
}

/** The store without a core: `loading` before the first one, `purged` with the reason after a close. */
export function noViews(reason: CloseReason | undefined): ViewsStore {
  const snapshot = closedSnapshot(reason)
  return {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    handles: [],
  }
}

/** The store over `handles`: it holds all of them or none. */
export function combineViews(handles: readonly ViewHandle[]): ViewsStore {
  let last: readonly ViewSnapshot[] | undefined
  return {
    handles,
    subscribe(listener) {
      const releases: (() => void)[] = []
      try {
        for (const handle of handles) releases.push(handle.subscribe(listener))
      } catch (error) {
        // `data.views-limit` на другому вигляді не лишає перший утриманим.
        for (const release of releases) release()
        throw error
      }
      return () => {
        for (const release of releases) release()
      }
    },
    getSnapshot() {
      const next = handles.map((handle) => handle.getSnapshot())
      if (
        last !== undefined &&
        last.length === next.length &&
        last.every((snapshot, i) => snapshot === next[i])
      ) {
        return last
      }
      last = next
      return next
    },
  }
}
