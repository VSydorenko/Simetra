import { useCallback, useMemo } from "react"
import {
  useCanEach,
  useTargetStates,
  type CanAnswer,
  type RowView,
  type TargetState,
  type UseTargetsInput,
} from "simetra/data/react"
import { standardAttribute, type CatalogEntry } from "simetra/model"
import { valueText, zonedTimeOf } from "simetra/ui/model"
import { useCatalogIndex, useTimeZone } from "./catalog"
import { valuesPresentation } from "./fields/ref-presentation"
import { useTextOptions, useTexts } from "./messages"

/** The title of a row; `undefined` — the row shows no values. */
type TitleOf = (
  row: RowView | undefined,
  entry: CatalogEntry
) => string | undefined

/** The title of a record by values read without a row of the store. */
export type TitleOfValues = (
  values: Readonly<Record<string, unknown>>,
  key: string,
  entry: CatalogEntry
) => string

/**
 * The title of a record, one rule for the heading of its card, the browser tab,
 * the bar, the lists of records and the numbers of a report: «№ 000123 від
 * 21.12.2026» for a kind with a number and a date, else its presentation. The
 * function is stable.
 */
export function useValuesTitle(): TitleOfValues {
  const { message } = useTexts()
  const options = useTextOptions()
  const timezone = useTimeZone()
  return useMemo(() => {
    /** Номер і дата; `undefined` — запис зветься інакше або їх ще не прочитано. */
    const numbered = (
      values: Readonly<Record<string, unknown>>,
      entry: CatalogEntry
    ): string | undefined => {
      const number = standardAttribute(entry, "number")
      const date = standardAttribute(entry, "date")
      if (
        number === undefined ||
        date === undefined ||
        // Застосунок назвав записи інакше: його назва старша.
        entry.presentation?.attribute !== number.name
      )
        return undefined
      const own = values[number.name]
      const moment = values[date.name]
      // Час у назві зайвий: у полі він є.
      const day =
        zonedTimeOf(moment, timezone)?.local.split("T")[0] ??
        moment ??
        undefined
      // Непрочитаного номера «Без номера» не називаємо.
      if (own === undefined || day === undefined) return undefined
      const text = valueText({ ...date, type: "Date" }, day, {
        ...options,
        timezone,
      })
      const digits =
        own === null || own === ""
          ? message("card.noNumber")
          : `${message("card.number")} ${String(own as string | number | bigint)}`
      return text.type === "text"
        ? `${digits} ${message("card.dated")} ${text.text}`
        : digits
    }
    return (values, key, entry) => {
      const text =
        numbered(values, entry) ?? valuesPresentation(values, key, entry)
      // Ключ людині нічого не каже: запис без представлення — «Без назви».
      return text === key ? message("card.unnamed") : text
    }
  }, [message, options, timezone])
}

/**
 * {@link useValuesTitle} of a row; `undefined` — the row shows no values: its key
 * would say nothing. The function is stable.
 */
export function useRecordTitle(): TitleOf {
  const title = useValuesTitle()
  return useCallback(
    (row, entry) =>
      row === undefined || row.state === "hidden" || row.state === "removed"
        ? undefined
        : title(row.values, row.key, entry),
    [title]
  )
}

/**
 * The title of a record out of its card: `named` with the text; `reading`;
 * `denied` — the user may not read the object; `unavailable` — the record is
 * deleted or no longer readable, which the server does not tell apart;
 * `unreadable` — the read failed, or this build is out of date.
 */
export type RecordTitle =
  | { readonly state: "named"; readonly text: string }
  | { readonly state: "reading" | "denied" | "unavailable" | "unreadable" }

/** The read of one record by the `status` of its view. */
export const READS = {
  loading: "reading",
  refreshing: "reading",
  ready: "read",
  error: "failed",
  purged: "closed",
} as const satisfies Record<string, TargetState["read"]>

/** Стан назви за рядком і читанням; право вже спитано. */
export function titleOf(
  { row, read, isStale }: TargetState,
  entry: CatalogEntry,
  title: TitleOf
): RecordTitle {
  const text = title(row, entry)
  if (text !== undefined) return { state: "named", text }
  if (read === "failed" || isStale) return { state: "unreadable" }
  if (row?.state === "removed" || read === "closed")
    return { state: "unavailable" }
  // `hidden` — ядро ще перечитує рядок після зміни прав, а не «доступ забрано».
  if (row !== undefined || read === "reading") return { state: "reading" }
  return { state: "unavailable" }
}

/**
 * The titles of many records by their keys, for a list of open or recent
 * records: one view per object, however many keys there are, kept fresh by the
 * signals. An object the user may not read is not read. Name every record of the
 * screen in one call.
 */
export function useRecordTitles(
  input: readonly UseTargetsInput[]
): (object: string, key: string) => RecordTitle {
  const { byRef } = useCatalogIndex()
  const title = useRecordTitle()
  // Перелік міг пережити об'єкт, а ядро на невідоме ім'я кидає виняток.
  const known = input.filter(({ object }) => byRef.has(object))
  // Без скоупу: запис може бути з іншого, ніж вибраний, а рядок судить сервер.
  const rights = useCanEach("read", known)
  const stateOf = useTargetStates(
    known.filter((_, i) => rights[i] !== "denied" && !waits(rights[i]))
  )
  const objects = known.map(({ object }) => object).join(",")
  return useMemo(() => {
    const rightOf = new Map(
      objects.split(",").map((object, i) => [object, rights[i]])
    )
    return (object, key) => {
      const right = rightOf.get(object)
      if (right === "denied") return { state: "denied" }
      if (waits(right)) return { state: "reading" }
      const entry = byRef.get(object)
      const state = stateOf(object, key)
      return entry === undefined || state === undefined
        ? { state: "unavailable" }
        : titleOf(state, entry, title)
    }
  }, [objects, rights, stateOf, byRef, title])
}

const waits = (right: CanAnswer | undefined) => right === "awaiting-snapshot"
