import { useEffect, useState } from "react"
import {
  useCanEach,
  useRowsEach,
  type RowView,
  type UseRowsInput,
} from "simetra/data/react"
import type { CatalogEntry, Filter } from "simetra/model"
import { isAnswered, joinMatches, useScans } from "../fields/match-scans"
import { TYPING_PAUSE_MS } from "../fields/ref-field"
import { recordSearch } from "../fields/ref-search"
import { useObjectScope } from "../selected-scope"

/** Скільки знаків треба, щоб питати сервер. */
const TEXT_MIN = 2
/**
 * Скільки об'єктів читає одна хвиля. Запит вміщує `READ_BATCH_MAX` частин;
 * решту місця лишено правам і звірці сторінки.
 */
const OBJECTS_MAX = 12
const ROWS_MAX = 3
/** Скільки читає: із запасом на рядки, що змінилися після читання. */
const ROWS_READ = 5

export interface SearchedObject {
  readonly object: string
  readonly entry: CatalogEntry
  /** Whether a found record can be opened. */
  readonly opens: boolean
}

export interface RecordMatches<T extends SearchedObject> {
  readonly found: readonly { readonly target: T; readonly row: RowView }[]
  /** The objects the user may read, in the given order. */
  readonly readable: readonly T[]
  /**
   * `idle` — the text is too short to ask; `loading` — not all is answered, but
   * `found` has what is; `ready` — the server answered it.
   */
  readonly state: "idle" | "loading" | "ready" | "failed"
  /** Not all is found: an object was not asked, or has more matches than given. */
  readonly isPart: boolean
  /** An object that was asked has matches not read, so «nothing» would be false. */
  readonly isCut: boolean
  /** Reads again what failed. */
  readonly retry: () => void
}

/**
 * The records of many objects by one typed text, a few of each: the first
 * objects in the given order, after a pause. One request reads what an index
 * finds in all of them, the next one scans those with too few rows. Only what the user
 * may read is asked, in the scope its list shows. Nothing of an older text is
 * given under a newer one.
 */
export function useRecordMatches<T extends SearchedObject>(
  targets: readonly T[],
  text: string
): RecordMatches<T> {
  const scopeOf = useObjectScope()
  const rights = useCanEach(
    "read",
    targets.map(({ object, entry }) => ({ object, scope: scopeOf(entry) }))
  )
  const readable = targets.filter(
    (_, i) => rights[i] === "allowed" || rights[i] === "server-decides"
  )
  /** Текст, який стоїть в умовах виглядів. */
  const [sent, setSent] = useState("")
  const wanted = text.length < TEXT_MIN ? "" : text
  useEffect(() => {
    if (wanted === sent) return
    // Порожнє запиту не шле, тож паузи не чекає.
    const pause = wanted === "" ? 0 : TYPING_PAUSE_MS
    const timer = setTimeout(() => setSent(wanted), pause)
    return () => clearTimeout(timer)
  }, [wanted, sent])

  const searched =
    sent === ""
      ? []
      : readable.flatMap((target) => {
          const { entry } = target
          const search = target.opens
            ? recordSearch(entry, scopeOf(entry), sent)
            : undefined
          return search === undefined ? [] : [{ target, search }]
        })
  const asked = searched.slice(0, OBJECTS_MAX)
  const reading = (
    { target, search }: (typeof asked)[number],
    where: Filter | undefined
  ): UseRowsInput => ({
    object: target.object,
    where: where!,
    orderBy: search.orderBy,
    // Шукає сервер, хоч яка стратегія об'єкта: як у полі посилання.
    residency: "window",
    pageSize: ROWS_READ,
  })
  const firsts = useRowsEach(asked.map((one) => reading(one, one.search.where)))
  const isSent = sent === wanted
  const isRead = firsts.every(({ status }) => status !== "loading")
  // Скан — лише де збігів за індексом менше, ніж показуємо, і лише за чинним
  // текстом.
  const scanned = asked.filter(
    ({ search }, i) =>
      search.rest !== undefined &&
      firsts[i]!.rows.length < ROWS_MAX &&
      isAnswered(firsts[i]!)
  )
  const scans = useScans(
    isSent && isRead ? scanned.map((one) => reading(one, one.search.rest)) : []
  )
  // Відповідь на попередній текст під новим показала б не той запис.
  const matched = isSent
    ? asked.map((one, i) => {
        const { target, search } = one
        const at = scanned.indexOf(one)
        const { rows, status, isCut } = joinMatches(
          firsts[i]!,
          at < 0 ? "needless" : scans?.[at]
        )
        const isFirst = new Set(firsts[i]!.rows.map(({ key }) => key))
        return {
          target,
          status,
          // Досить перших — решти не питали, і чи є вона, невідомо.
          isCut:
            isCut ||
            search.isPart === true ||
            (at < 0 && search.rest !== undefined),
          rows: rows.filter(search.test),
          isFirst: (row: RowView) => isFirst.has(row.key),
        }
      })
    : []
  const isCut = matched.some((one) => one.isCut)
  const states = matched.map(({ status }) => status)
  const shown = matched.flatMap(({ target, rows, isFirst }) =>
    rows
      .slice(0, ROWS_MAX)
      .map((row) => ({ target, row, isFirst: isFirst(row) }))
  )
  return {
    // Друга хвиля стає під першою: рядки, які людина вже бачить, не зсуваються.
    found: [
      ...shown.filter((one) => one.isFirst),
      ...shown.filter((one) => !one.isFirst),
    ],
    readable,
    state:
      wanted === ""
        ? "idle"
        : !isSent || states.includes("loading") || waits(rights)
          ? "loading"
          : states.includes("error")
            ? "failed"
            : "ready",
    isPart:
      isCut ||
      (isSent && searched.length > OBJECTS_MAX) ||
      matched.some(({ rows }) => rows.length > ROWS_MAX),
    isCut,
    retry: () => {
      for (const result of [...firsts, ...(scans ?? [])])
        if (result.status === "error") result.refresh()
    },
  }
}

const waits = (rights: readonly string[]) =>
  rights.includes("awaiting-snapshot")
