import type { CommandError } from "simetra/model"
import type { DataError, DataStateCode } from "./errors"
import { runtimeHandleOf } from "./runtime/handle"
import type { DataRuntime } from "./runtime/runtime"
import type { CoreSession } from "./store/core"
import type {
  CloseReason,
  RowState,
  RowView,
  SectionLine,
  ViewSnapshot,
  ViewSpec,
  WritableAnswer,
} from "./store/types"
import { combineViews, noViews } from "./views"

/** What came of {@link CardReader.reread}. */
export type RereadAnswer = "read" | "not-read" | "closed"

/** What a card reads. */
export interface CardInput {
  /** Logical object name `"<kind>.<name>"`. */
  readonly object: string
  /** The row key. */
  readonly id: string
  /** Tabular sections to read with the header. */
  readonly tabularSections?: readonly string[]
  /**
   * Single-target `Ref` attributes of the header whose target rows are read
   * with the card: `row.refs` carries them.
   */
  readonly include?: readonly string[]
}

/** One tabular section of a card. */
export interface CardSection {
  readonly lines: readonly SectionLine[]
  /**
   * Every line is loaded and was read for the confirmed header version the
   * card shows: only then may a full array of the section be built from
   * {@link lines}. `false` also while the lines shown are older than the
   * header (a write or a change raised its version and the re-read has not
   * landed), while a newer header version is known and while the store holds
   * no header. In the first frame after a hydration it can be `false` where the
   * server frame had `true`, never the other way; the re-read that follows
   * the hydration makes it `true`.
   */
  readonly complete: boolean
  readonly ownerState: RowState
}

/** The facts of a card at one moment; the same object while nothing changed. */
export interface CardSnapshot {
  /** The header; `undefined` until it is read, `removed` keeps the place. */
  readonly row: RowView | undefined
  readonly tabularSections: Readonly<Record<string, CardSection>>
  /** The confirmed version of the header. */
  readonly version: number | undefined
  /**
   * The row version epoch of {@link version}; absent — no header, or the
   * row has none. Together they are the base of a write: a draft that outlives
   * the shown row must keep the pair and pass both (`expectedVersion`,
   * `versionEpoch`).
   */
  readonly versionEpoch?: string
  /**
   * Why the row may not be edited now (`"ok"` or the first reason of the
   * closed list, `docs/architecture/client-data.md` «Публічний API читання»): `core.writable(object, id)`;
   * `"stale-client"` without a live core (none held, or the held one is
   * disposed).
   */
  readonly writable: WritableAnswer
  /**
   * The same answer for one field, the one fact that says whether the field
   * may be edited: `"stale-field"` for a field older than the row and for a
   * lazy field not read yet (absent from `row.values`; {@link writable}
   * ignores it); `"stale-client"` for a field whose value the loaded catalog
   * does not know (an own `undefined` in `row.values`): only a reload of the
   * page makes it editable, the other fields are not affected. The function is stable for one snapshot.
   */
  fieldWritable(field: string): WritableAnswer
  /** `writable === "ok"`. */
  readonly editable: boolean
  readonly status: ViewSnapshot["status"]
  readonly error?: CommandError | DataError<DataStateCode>
  readonly reason?: CloseReason | "access-changed"
  readonly needsRefresh: boolean
  /**
   * The object is marked stale-client (see `UseRowsResult.isStale`); the
   * staleness of the header is `row.state` and `row.staleFields`.
   */
  readonly isStale: boolean
}

/** What a reader of a card does besides {@link CardSnapshot}. */
export interface CardActions {
  /**
   * The header at the moment of the call, not of the last frame: a write or a
   * close of the same event is already there. For judging in an event handler
   * what an exit would lose; never for display (use {@link row}) and never for
   * a consent of the user, which belongs to the frame they saw. `purged` — the
   * runtime of this frame was closed or replaced, or the access to the row was
   * withdrawn; `false` while there was no runtime yet. A missing `row` alone means no loss: the header is not read, or the
   * card was unmounted and its view released. Do not rely on it after unmount.
   */
  now(): { readonly row: RowView | undefined; readonly purged: boolean }
  /** Re-reads the views of the card, as `UseRowsResult.refresh` does. */
  refresh(): void
}

/**
 * Reads one card without React: the header row and the requested tabular
 * sections. It belongs to one runtime: after `dispose()` or a replacement in
 * the holder it stays `purged`, so make another one for the next runtime.
 */
export interface CardReader extends CardActions {
  /** The object of the card, as in its {@link CardInput}. */
  readonly object: string
  getSnapshot(): CardSnapshot
  /**
   * Holds the views of the card and reads them on the first hold; returns the
   * release function. Throws `DataError` `data.views-limit` when they do not
   * fit the limit.
   */
  subscribe(listener: () => void): () => void
  /**
   * Reads the card anew and says what came of it; never rejects. While the
   * server does not answer, it settles only when `limits.readTimeoutMs` is
   * below `limits.revalidateIntervalMs`, and after several read limits.
   * `read` — an answer to a read started after this call is applied to every
   * view of the card, and nothing waits for a confirmation: only then
   * a missing or `removed` row means the server shows none (`hidden` never
   * does). `not-read` — a failure, a discarded or refused read, a view nobody
   * holds: it says nothing about the row. `read` does not promise that nothing newer is known: a
   * change announced meanwhile leaves `row.state` `"stale"`, so look at it
   * before you trust the values. `closed` — the runtime ended. A
   * `purged` card opens anew, as with {@link CardActions.refresh}.
   */
  reread(): Promise<RereadAnswer>
}

// Старшинство стану комбінації виглядів: закрите й помилка важать більше за
// завантаження; `loading` лише тоді, коли шапки ще немає.
const PRECEDENCE = ["purged", "error", "loading", "refreshing"] as const

function combineStatus(
  snapshots: readonly ViewSnapshot[],
  hasRow: boolean
): ViewSnapshot["status"] {
  for (const status of PRECEDENCE) {
    if (snapshots.some((s) => s.status === status)) {
      return status === "loading" && hasRow ? "refreshing" : status
    }
  }
  return "ready"
}

/**
 * The composition of a card: the only one, for the hook and for
 * {@link cardReader}. `id: null` (only the hook passes it) — there is no row to
 * read: no view, with a live core or without one.
 */
export function cardStore(
  core: CoreSession | undefined,
  reason: CloseReason | undefined,
  {
    object,
    id,
    tabularSections: sections = [],
    include = [],
  }: Omit<CardInput, "id"> & { readonly id: string | null }
): CardReader {
  const specs: readonly ViewSpec[] =
    id === null
      ? []
      : [
          {
            kind: "card",
            object,
            key: id,
            // Без переліку — та сама форма, що й без `include`: той самий вигляд.
            ...(include.length === 0 ? {} : { include }),
          },
          ...sections.map((section) => ({
            kind: "section" as const,
            object,
            owner: id,
            section,
          })),
        ]
  // Без ключа виглядів немає й без ядра: його `loading` тут був би чеканням
  // нічого.
  const views =
    core !== undefined
      ? combineViews(specs.map((spec) => core.view(spec)))
      : id === null
        ? combineViews([])
        : noViews(reason)

  function snapshotOf(snapshots: readonly ViewSnapshot[]): CardSnapshot {
    const row = snapshots[0]?.rows[0]
    const tabularSections: Record<string, CardSection> = {}
    sections.forEach((name, i) => {
      const section = snapshots[i + 1]?.section
      if (section !== undefined) {
        tabularSections[name] = {
          lines: section.lines,
          complete: section.complete,
          ownerState: section.ownerState,
        }
      }
    })
    const live =
      row !== undefined && row.state !== "removed" && row.state !== "hidden"
        ? row
        : undefined
    // Тримач повертає і закритий напряму рантайм (`dispose()` без
    // `replace`). Живість судить токен, а не `signal`: слухачі знімка закриття
    // читають картку ще до `abort`.
    const alive = core?.token().valid === true ? core : undefined
    const answer = (field?: string): WritableAnswer => {
      if (id === null) return "stale-row"
      if (alive === undefined) return "stale-client"
      return alive.writable(object, id, field)
    }
    const writable = answer()
    const failed = snapshots.find((s) => s.error !== undefined)
    const closed = snapshots.find((s) => s.reason !== undefined)
    return {
      row,
      tabularSections,
      version: live?.version,
      ...(live?.versionEpoch === undefined
        ? {}
        : { versionEpoch: live.versionEpoch }),
      writable,
      fieldWritable: answer,
      editable: writable === "ok",
      status: combineStatus(snapshots, row !== undefined),
      ...(failed?.error === undefined ? {} : { error: failed.error }),
      ...(closed?.reason === undefined ? {} : { reason: closed.reason }),
      needsRefresh: snapshots.some((s) => s.needsRefresh),
      isStale: snapshots.some((s) => s.isStale === true),
    }
  }

  let last:
    | { readonly from: readonly ViewSnapshot[]; readonly card: CardSnapshot }
    | undefined
  return {
    object,
    subscribe: views.subscribe,
    getSnapshot() {
      const from = views.getSnapshot()
      if (last?.from !== from) last = { from, card: snapshotOf(from) }
      return last.card
    },
    now() {
      const header = views.handles[0]?.getSnapshot() ?? views.getSnapshot()[0]
      return { row: header?.rows[0], purged: header?.status === "purged" }
    },
    refresh() {
      for (const handle of views.handles) handle.refresh()
    },
    async reread() {
      if (core === undefined) return "closed"
      // Без ключа читати нічого: «read» сказало б, що сервер відповів.
      const read = specs.length > 0 && (await core.reread(specs))
      if (core.signal.aborted) return "closed"
      return read ? "read" : "not-read"
    },
  }
}

/** Reads one card of `runtime` without React; `useRow` shows the same facts. */
export function cardReader(runtime: DataRuntime, input: CardInput): CardReader {
  return cardStore(runtimeHandleOf(runtime).core, undefined, input)
}
