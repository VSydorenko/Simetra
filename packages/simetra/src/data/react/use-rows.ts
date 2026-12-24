import { useMemo } from "react"
import type { Filter, OrderBy } from "simetra/model"
import type { DataError, DataStateCode } from "../errors"
import type { CommandError } from "simetra/model"
import type {
  CloseReason,
  RowView,
  ViewHandle,
  ViewSnapshot,
} from "../store/types"
import { useCoreSource } from "./provider"
import { useViews } from "./views"

export interface UseRowsInput {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  where?: Filter
  orderBy?: OrderBy
  /** Attributes of a single-target `Ref` whose rows come with each row. */
  include?: readonly string[]
  /**
   * Reads a window of the object whatever its runtime `residency`: a list that
   * is searched by the server.
   */
  residency?: "window"
}

/** The result of {@link useRows}: one immutable snapshot and its actions. */
export interface UseRowsResult {
  readonly rows: readonly RowView[]
  readonly status: ViewSnapshot["status"]
  readonly error?: CommandError | DataError<DataStateCode>
  readonly reason?: CloseReason | "access-changed"
  readonly strategy?: "full" | "window"
  readonly truncated?: boolean
  readonly atStart?: boolean
  readonly atEnd?: boolean
  readonly hasNewRows: boolean
  readonly needsRefresh: boolean
  /**
   * The object is marked stale-client
   * (`docs/architecture/client-data.md` «Звірка сумісності й контракт сесії»):
   * this build no longer matches the server contract of its kernel and no write
   * passes. Row staleness is another fact: `RowView.state` `stale`,
   * `staleFields`.
   */
  readonly isStale: boolean
  /** Window only: changes with every new composition; a list host remounts by it. */
  readonly chain?: number
  /** Window only: where the host scrolls when a new chain replaces the old one. */
  readonly target?: "start" | "end" | "keep"
  setVisibleRange(range: { first: number; last: number }): void
  loadBefore(): void
  loadAfter(): void
  refresh(): void
  showNew(): void
}

const noop = () => {}

function toResult(
  snapshot: ViewSnapshot,
  handle: ViewHandle | undefined
): UseRowsResult {
  // `staleComposition` — факт знімка вигляду, не результату хука.
  const shown = { ...snapshot }
  delete shown.staleComposition
  return {
    ...shown,
    isStale: snapshot.isStale === true,
    setVisibleRange: handle ? (r) => handle.setVisibleRange(r) : noop,
    loadBefore: handle ? () => handle.loadBefore() : noop,
    loadAfter: handle ? () => handle.loadAfter() : noop,
    refresh: handle ? () => handle.refresh() : noop,
    showNew: handle ? () => handle.showNew() : noop,
  }
}

// `bigint` і його цілий текст — один ключ, як і одна форма вигляду.
function viewKey(object: string, parts: readonly unknown[]): string {
  return JSON.stringify([object, ...parts], (_, v: unknown) =>
    typeof v === "bigint" ? String(v) : v
  )
}

/**
 * The rows of an object: `full` or `window` by the runtime `residency`, a
 * window when the input asks for one. The result is the same object while the
 * view is unchanged; no Suspense.
 */
export function useRows(input: UseRowsInput): UseRowsResult {
  const source = useCoreSource()
  const { object, where, orderBy, include, residency } = input
  const { snapshots, handles } = useViews(
    source,
    (core) => [
      {
        kind: residency ?? core.residencyOf(object),
        object,
        where,
        orderBy,
        include,
      },
    ],
    viewKey(object, [
      where ?? null,
      orderBy ?? null,
      include ?? null,
      residency ?? null,
    ])
  )
  const snapshot = snapshots[0]!
  const handle = handles[0]
  return useMemo(() => toResult(snapshot, handle), [snapshot, handle])
}
