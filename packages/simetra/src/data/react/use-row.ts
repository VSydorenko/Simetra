import { useMemo } from "react"
import type { CommandError } from "simetra/model"
import type { DataError, DataStateCode } from "../errors"
import type {
  CloseReason,
  RowState,
  RowView,
  SectionLine,
  ViewSnapshot,
  WritableAnswer,
} from "../store/types"
import { useCoreSource } from "./provider"
import { useViews } from "./views"

export interface UseRowInput {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The row key. */
  id: string
  /** Tabular sections to read with the header. */
  tabularSections?: readonly string[]
}

/** One tabular section of a card. */
export interface CardSection {
  readonly lines: readonly SectionLine[]
  /**
   * Every line is loaded and was read for the confirmed header version the
   * card shows: only then may a full array of the section be built from
   * {@link lines}. `false` also while the lines shown are older than the
   * header (a write or a change raised its version and the re-read has not
   * landed) and while a newer header version is known. Until the end of a
   * hydration it is what the server frame showed; from then on, with no header
   * in the store, `false` until the re-read lands.
   */
  readonly complete: boolean
  readonly ownerState: RowState
}

export interface UseRowResult {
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
   * ignores it). The function is stable for one snapshot.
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

/** One card: the header row and the requested tabular sections. */
export function useRow(input: UseRowInput): UseRowResult {
  const source = useCoreSource()
  const { object, id } = input
  const sections = input.tabularSections ?? []
  const { snapshots, handles } = useViews(
    source,
    () => [
      { kind: "card", object, key: id },
      ...sections.map((section) => ({
        kind: "section" as const,
        object,
        owner: id,
        section,
      })),
    ],
    JSON.stringify([object, id, sections])
  )
  return useMemo(() => {
    const row = snapshots[0]!.rows[0]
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
    const needsRefresh = snapshots.some((s) => s.needsRefresh)
    const isStale = snapshots.some((s) => s.isStale === true)
    // Тримач повертає і закритий напряму рантайм (`dispose()` без
    // `replace`): живе лише ядро, чия сесія не закрита.
    const core =
      source.core === undefined || source.core.signal.aborted
        ? undefined
        : source.core
    const writable: WritableAnswer =
      core === undefined ? "stale-client" : core.writable(object, id)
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
      fieldWritable: (field) =>
        core === undefined ? "stale-client" : core.writable(object, id, field),
      editable: writable === "ok",
      status: combineStatus(snapshots, row !== undefined),
      ...(failed?.error === undefined ? {} : { error: failed.error }),
      ...(closed?.reason === undefined ? {} : { reason: closed.reason }),
      needsRefresh,
      isStale,
      now: () => {
        // Замикання кадру, а не посилання: хендл той самий, що дав цей кадр,
        // тож незакомічений кадр іншої картки відповіді не підмінить. Без ядра
        // хендлів немає — тоді говорить знімок кадру.
        const header = handles[0]?.getSnapshot() ?? snapshots[0]!
        return { row: header.rows[0], purged: header.status === "purged" }
      },
      refresh: () => {
        for (const handle of handles) handle.refresh()
      },
    }
  }, [snapshots, handles, source.core])
}
