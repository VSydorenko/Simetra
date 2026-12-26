import { useEffect, useState } from "react"
import { useCanEach, useRowsEach, type RowView } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { TYPING_PAUSE_MS } from "../fields/ref-field"
import { recordSearch } from "../fields/ref-search"
import { useObjectScope } from "../selected-scope"

/** Скільки знаків треба, щоб питати сервер. */
const TEXT_MIN = 2
/**
 * Скільки об'єктів читає одна пауза в наборі. Запит вміщує `READ_BATCH_MAX`
 * частин; решту місця лишено правам і звірці сторінки.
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
  /** `idle` — the text is too short to ask; `ready` — the server answered it. */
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
 * objects in the given order, in one request after a pause. Only what the user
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
  const results = useRowsEach(
    asked.map(({ target, search }) => ({
      object: target.object,
      where: search.where,
      orderBy: search.orderBy,
      // Шукає сервер, хоч яка стратегія об'єкта: як у полі посилання.
      residency: "window" as const,
      pageSize: ROWS_READ,
    }))
  )
  const isSent = sent === wanted
  // Відповідь на попередній текст під новим показала б не той запис.
  const matched = isSent
    ? asked.map(({ target, search }, i) => ({
        target,
        rows: results[i]!.rows.filter(search.test),
      }))
    : []
  const isCut = isSent && results.some(({ atEnd }) => atEnd === false)
  const states = results.map(({ status }) => status)
  return {
    found: matched.flatMap(({ target, rows }) =>
      rows.slice(0, ROWS_MAX).map((row) => ({ target, row }))
    ),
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
      for (const result of results)
        if (result.status === "error") result.refresh()
    },
  }
}

const waits = (rights: readonly string[]) =>
  rights.includes("awaiting-snapshot")
