import { useMemo, useSyncExternalStore } from "react"
import type { Filter, MetadataRef, OrderBy } from "simetra/model"
import type { ResultSnapshot, ResultSpec } from "../store/result-view"
import type { ResultHandle } from "../store/subsets"
import type { CloseReason } from "../store/types"
import { viewKey } from "./view-key"
import { useCoreSource } from "./provider"

export interface UseResultInput {
  readonly query: {
    readonly register: MetadataRef
    /** `"records"`, `"movements"` or a virtual table with its parameters. */
    readonly source: ResultSpec["source"]
    readonly where?: Filter
    readonly orderBy?: OrderBy
  }
  /** Columns of a single-target `Ref` whose rows come as `refs`. */
  readonly include?: readonly string[]
}

/** The result of {@link useResult}: one immutable snapshot and its actions. */
export interface UseResultResult extends Omit<ResultSnapshot, "isStale"> {
  /** The register is marked stale-client: its rows are hidden and not read. */
  readonly isStale: boolean
  /**
   * Reads a larger answer; the shown rows stay until it comes. Without
   * `hasMore` it does nothing; after a failure it asks for the same rows again.
   */
  loadMore(): void
  /** Reads as many rows again as the view was last asked for. */
  refresh(): void
}

const noop = () => {}

// Без ядра читати нічим: `loading` до першого, `purged` з причиною після. Свій
// знімок, а не з `store/result-view.ts`: значення звідти втягло б ядро сховища у
// вхід `simetra/data/react`.
function withoutCore(reason: CloseReason | undefined): ResultHandle {
  const snapshot: ResultSnapshot = {
    ...(reason === undefined
      ? { status: "loading" }
      : { status: "purged", reason }),
    ...{ rows: [], hasMore: false, atLimit: false, isUnconfirmed: false },
  }
  return {
    getSnapshot: () => snapshot,
    subscribe: () => noop,
    ...{ refresh: noop, grow: noop },
  }
}

/**
 * Rows of a register: an answer that is replaced whole, never edited. It starts
 * with 200 rows and grows by `loadMore` up to `REGISTER_READ_LIMIT_MAX`. A
 * change of `query` or `include` is another view, from its first 200 rows. The
 * number of rows belongs to the held view, not to the hook: two hooks with an
 * equal input grow together, and the same input mounted again before the view is
 * released shows as many rows as it was left with.
 * The result is the same object while the view is unchanged; no Suspense. A
 * refused input is thrown while rendering, as in `useRows`.
 */
export function useResult(input: UseResultInput): UseResultResult {
  const source = useCoreSource()
  const { core } = source
  const reason = core === undefined ? source.reason : undefined
  const { query, include } = input
  const { register, where, orderBy } = query
  const object = `${register.kind}.${register.name}`
  const inputKey = viewKey(object, [
    query.source,
    where ?? null,
    orderBy ?? null,
    include ?? null,
  ])
  const handle = useMemo(
    () =>
      core === undefined
        ? withoutCore(reason)
        : core.result({
            ...{ kind: "result", object, source: query.source },
            ...(where === undefined ? {} : { where }),
            ...(orderBy === undefined ? {} : { orderBy }),
            ...(include === undefined ? {} : { include }),
          }),
    // Вхід описує `inputKey`: він і є канонічним образом запиту.
    [core, reason, inputKey]
  )
  const snapshot = useSyncExternalStore(
    handle.subscribe,
    handle.getSnapshot,
    handle.getSnapshot
  )
  return useMemo(
    () => ({
      ...snapshot,
      isStale: snapshot.isStale === true,
      loadMore: handle.grow,
      refresh: handle.refresh,
    }),
    [snapshot, handle]
  )
}
