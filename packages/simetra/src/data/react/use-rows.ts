import { useMemo } from "react"
import type { Filter, OrderBy } from "simetra/model"
import type { DataError, DataStateCode } from "../errors"
import type { CommandError } from "simetra/model"
import type { CoreSession } from "../store/core"
import type {
  CloseReason,
  RowView,
  ViewHandle,
  ViewSnapshot,
  ViewSpec,
} from "../store/types"
import { useCoreSource } from "./provider"
import { viewKey } from "./view-key"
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
  /**
   * The rows of one page of the window, for a short list of matches: an integer
   * from 1 to `READ_LIMIT_MAX`, only together with `residency: "window"`.
   */
  pageSize?: number
}

/** The result of {@link useRows}: one immutable snapshot and its actions. */
export interface UseRowsResult {
  readonly rows: readonly RowView[]
  readonly status: ViewSnapshot["status"]
  readonly error?: CommandError | DataError<DataStateCode>
  readonly reason?: CloseReason | "access-changed"
  /** The values of the `orderBy` fields through references, by row key. */
  readonly cells?: ViewSnapshot["cells"]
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
  return {
    ...snapshot,
    isStale: snapshot.isStale === true,
    setVisibleRange: handle ? (r) => handle.setVisibleRange(r) : noop,
    loadBefore: handle ? () => handle.loadBefore() : noop,
    loadAfter: handle ? () => handle.loadAfter() : noop,
    refresh: handle ? () => handle.refresh() : noop,
    showNew: handle ? () => handle.showNew() : noop,
  }
}

/**
 * The rows of an object: `full` or `window` by the runtime `residency`, a
 * window when the input asks for one. The result is the same object while the
 * view is unchanged; no Suspense.
 */
export function useRows(input: UseRowsInput): UseRowsResult {
  const source = useCoreSource()
  const { snapshots, handles } = useViews(
    source,
    (core) => [specOf(core, input)],
    keyOf(input)
  )
  const snapshot = snapshots[0]!
  const handle = handles[0]
  return useMemo(() => toResult(snapshot, handle), [snapshot, handle])
}

const specOf = (
  core: CoreSession,
  { object, where, orderBy, include, residency, pageSize }: UseRowsInput
): ViewSpec => ({
  // Розмір без явного вікна ядро відхиляє: інакше той самий виклик діяв би чи
  // ні залежно від стратегії, яку обрав застосунок.
  kind:
    residency ??
    (pageSize === undefined ? core.residencyOf(object, orderBy) : "full"),
  object,
  where,
  orderBy,
  include,
  ...(pageSize === undefined ? {} : { pageSize }),
})

const keyOf = ({
  object,
  where,
  orderBy,
  include,
  residency,
  pageSize,
}: UseRowsInput): string =>
  viewKey(object, [
    where ?? null,
    orderBy ?? null,
    include ?? null,
    residency ?? null,
    pageSize ?? null,
  ])

/**
 * {@link useRows} of every input, in their order: for a search over many
 * objects, whose number changes between renders. The views open together, so
 * their first reads go in one request while they fit its parts. An empty list
 * gives `[]`; without a data runtime every answer is that of its state.
 */
export function useRowsEach(
  inputs: readonly UseRowsInput[]
): readonly UseRowsResult[] {
  const source = useCoreSource()
  const key = JSON.stringify(inputs.map(keyOf))
  const { snapshots, handles } = useViews(
    source,
    (core) => inputs.map((input) => specOf(core, input)),
    key
  )
  return useMemo(
    // Без ядра вигляд один на всі входи: ще не відкрито чи вже закрито.
    () =>
      inputs.map((_, i) => toResult(snapshots[i] ?? snapshots[0]!, handles[i])),
    // `inputs` описує `key`.
    [key, snapshots, handles]
  )
}
