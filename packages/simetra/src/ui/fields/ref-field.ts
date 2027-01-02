import {
  createElement,
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react"
import {
  useCan,
  useRow,
  useRowsEach,
  type CanAnswer,
  type UseRowsInput,
} from "simetra/data/react"
import {
  pickableTarget,
  type CatalogEntry,
  type CatalogEntryAttribute,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useCatalogIndex } from "../catalog"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Combobox, ComboboxList, ComboboxStatus } from "../primitives/combobox"
import { neverEmpty } from "../folder"
import {
  isUnnamed,
  READS,
  titleOf,
  useRefTitle,
  useTitleWords,
  type RecordTitle,
  type TitleOf,
} from "../record-title"
import type { FieldControl } from "../primitives/field"
import { INPUT_REASONS, type InputReason } from "./input-refusal"
import { useFoundByText } from "./found-by-text"
import { isAnswered, joinMatches, useScans } from "./match-scans"
import { givenTarget, useTargetTitle, type HostTarget } from "./ref-label"
import {
  PICK,
  RefActions,
  RefWindows,
  useWindowsAllowed,
  type OpenedWindows,
} from "./ref-windows"
import {
  refQuery,
  refRowTest,
  sharedScope,
  type EditedRecord,
  type RefQuery,
  type RowScope,
} from "./ref-search"

/** Пауза в наборі, після якої текст іде в умову запиту. */
export const TYPING_PAUSE_MS = 250

/** Скільки збігів показує перелік: далі людина уточнює текст, а не гортає. */
const MATCHES_MAX = 20

export interface RefFieldProps extends FieldControl {
  attribute: CatalogEntryAttribute
  value: unknown
  /** With `reason` the text typed is no choice: `value` is the one before it. */
  onChange(value: unknown, reason?: InputReason): void
  disabled?: boolean
  rowScope?: RowScope | null
  /** The record the field fills; a condition of a list has none. */
  record?: EditedRecord
  /** With a title given the field reads nothing itself. */
  target?: HostTarget
  /** The name of the control in a form; the attribute name without it. */
  name?: string
  /** What the empty input says. */
  hint?: string | undefined
  /** What stands in place of the field when the target cannot be picked. */
  shown: ReactNode
}

/** A reference to one object: typing finds the row of the target. */
export function RefField({ shown, ...props }: RefFieldProps): ReactNode {
  const entry = pickableTarget(props.attribute, useCatalogIndex())
  return entry === undefined
    ? shown
    : createElement(RefPicker, { ...props, entry })
}

function RefPicker({
  entry,
  attribute,
  value,
  onChange,
  disabled,
  rowScope,
  record,
  target,
  name = attribute.name,
  hint,
  ...control
}: Omit<RefFieldProps, "shown"> & { entry: CatalogEntry }): ReactElement {
  const { key, title, isWords, right } = useRefLabel(
    ...([entry, attribute, value, rowScope, target, useRefTitle()] as const)
  )
  const wordsOf = useTitleWords()
  const text = title === undefined ? "" : wordsOf(title)
  const label = isWords ? "" : text
  // Слова стану стоять підказкою: текстом поля вони пішли б у пошук разом із
  // набраним.
  const words = isWords ? text : ""
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState<string | null>(null)
  // Хост зняв відмову сам (скасовано правки): набране вже ні до чого.
  const refused = control["aria-invalid"] === true
  const [wasRefused, setWasRefused] = useState(refused)
  if (refused !== wasRefused) {
    setWasRefused(refused)
    if (!refused && !open) setTyped(null)
  }
  /** Typed, but not chosen from the list. */
  const pending = typed?.trim() ?? ""
  const unanswered = pending !== "" && pending !== label
  const input = useRef<HTMLInputElement>(null)
  /** A choice was given since the list opened. */
  const chose = useRef(false)
  // Повтор читання стоїть у переліку, а клавіатура людини — у полі.
  const retry = useRef<(() => void) | null>(null)
  const allowed = useWindowsAllowed()
  const [windows, setWindows] = useState<OpenedWindows>()
  /** A window of the field is open and has given nothing yet. */
  const awaited = useRef(false)
  /** The list or the window of the field is gone, maybe without a choice. */
  const close = (by: "leave" | "done") => {
    // Набране без вибору не зникає мовчки: запис пішов би без нього.
    if (by === "leave" && unanswered) {
      chose.current = false
      onChange(value, INPUT_REASONS.notChosen)
      return
    }
    setTyped(null)
    // Вибір уже віддано, а `value` цього кадру — ще попереднє.
    if (chose.current) chose.current = false
    // Після перемонтування відмова чернетки лишилась, а набраного вже немає:
    // її знімає `Escape` чи той самий вибір. Поле, якого не заповнювали,
    // значення не має: порожнє — це `null`.
    else if (refused && (typed !== null || by === "done"))
      onChange(value ?? null)
  }
  const latest = useRef(close)
  useLayoutEffect(() => {
    latest.current = close
  })
  const field = createElement(Combobox, {
    ...control,
    inputRef: input,
    name,
    "data-field": attribute.name,
    disabled,
    value: key,
    text: typed ?? label,
    placeholder: typed === null && words !== "" ? words : undefined,
    hint,
    open,
    onOpenChange: (next, by) => {
      // Фокус пішов у вікно цього ж поля: набране чекає на його відповідь.
      if (windows !== undefined) return
      setOpen(next)
      if (next) {
        chose.current = false
        return
      }
      close(by)
    },
    onType: setTyped,
    revertible: typed !== null && (typed !== label || words !== ""),
    onIdleEnter: () => {
      retry.current?.()
      // Форма довкола пішла б без набраного: спершу вибір.
      return retry.current !== null || unanswered
    },
    onChoose: (next) => {
      // Порожнього сервер не прийме: вибір лишається.
      if (next === null && neverEmpty(attribute)) return false
      setTyped(null)
      chose.current = true
      onChange(next)
      return true
    },
    onAction: (action) => {
      setOpen(false)
      awaited.current = true
      setWindows(action === PICK ? { pick: pending } : { create: pending })
    },
    // Вигляд цілі є, лише поки перелік відкрито.
    children: open
      ? createElement(Matches, {
          attribute,
          entry,
          rowScope,
          record,
          // Дії — лише полю запису: умова відбору бере самі збіги.
          actions: record !== undefined && allowed,
          text: typed ?? "",
          right,
          input,
          retry,
        })
      : null,
  })
  return createElement(
    Fragment,
    null,
    field,
    windows === undefined || record === undefined
      ? null
      : createElement(RefWindows, {
          ...{ attribute, entry, rowScope, record },
          current: key,
          opened: windows,
          onOpened: setWindows,
          onKey: (next) => {
            if (!awaited.current) return
            awaited.current = false
            setWindows(undefined)
            setTyped(null)
            onChange(next)
          },
          onClose: () => {
            if (!awaited.current) return
            awaited.current = false
            setWindows(undefined)
            // Вікно могло чекати відповіді людини, а поле — дістати інше
            // значення.
            latest.current("leave")
          },
        })
  )
}

/**
 * The title of the chosen row of `entry`, by its live row and the right to read
 * it; `undefined` — nothing is chosen. `titleOfRow` is stable.
 */
export function useRefLabel(
  entry: CatalogEntry,
  attribute: CatalogEntryAttribute,
  value: unknown,
  rowScope: RowScope | null | undefined,
  target: HostTarget | undefined,
  titleOfRow: TitleOf
): {
  key: string | null
  title: RecordTitle | undefined
  /** The title is no name of the record but words about it, «Untitled» too. */
  isWords: boolean
  right: CanAnswer
} {
  const object = `${entry.kind}.${entry.name}`
  const key = typeof value === "string" && value !== "" ? value : null
  const right = useTargetRight(entry, attribute, rowScope)
  const readable = right === "allowed" || right === "server-decides"
  // Підпис — лише з живого рядка: власної копії поле не тримає, бо вона
  // пережила б втрату доступу.
  const given = givenTarget(target, key)
  const givenTitle = useTargetTitle()
  const { row, status, isStale } = useRow({
    object,
    id: given === undefined && readable ? key : null,
  })
  const titleNow = (): RecordTitle => {
    if (given !== undefined) return givenTitle(given, entry)
    // Без права картки не читають, тож і стану читання немає.
    if (right === "denied") return { state: "denied" }
    if (right === "awaiting-snapshot") return { state: "reading" }
    return titleOf({ row, read: READS[status], isStale }, entry, titleOfRow)
  }
  const title = key === null ? undefined : titleNow()
  const shown = given === undefined ? row : "key" in given ? given : undefined
  const isWords = title?.state !== "named" || isUnnamed(shown, entry)
  return { key, title, isWords, right }
}

export interface RefMatchesProps {
  attribute: CatalogEntryAttribute
  entry: CatalogEntry
  rowScope: RowScope | null | undefined
  /** The record the field fills; a condition has none. */
  record?: EditedRecord | undefined
  text: string
  /** The right to read the target. */
  right: CanAnswer
  /** The list is not seen now: nothing is read. */
  isPaused?: boolean
  /** More matches can be reached by the actions of the list. */
  actions?: boolean
  children(this: void, found: RefFound): ReactNode
}

/** What the search of a reference has found for the text. */
export interface RefFound {
  /** `index` — the place of the match in what was read: it does not move. */
  readonly rows: readonly {
    readonly key: string
    readonly label: string
    /** By which field it is found, when the name does not say it. */
    readonly note: string | undefined
    readonly index: number
  }[]
  /** How many places were read, those of the rows that are not offered too. */
  readonly places: number
  /** What the list says about itself. */
  readonly said: MessageKey | undefined
  /** Reads again what could not be read; `undefined` — nothing has failed. */
  readonly retry: (() => void) | undefined
  /** The target has no list to search in now: {@link said} tells why. */
  readonly isClosed: boolean
}

/**
 * The matches of a typed text in the target of a reference: the one search of
 * every list a reference is chosen from. It reads while it is rendered.
 */
export function RefMatches(props: RefMatchesProps): ReactNode {
  const { attribute, entry, rowScope, record, right } = props
  const found = (base: OpenQuery | undefined, closed?: MessageKey) =>
    // Той самий елемент для кожної відповіді права: рядок пошуку довкола збігів
    // фокуса не губить.
    createElement(Found, { ...props, base, closed })
  if (props.isPaused === true) return found(undefined)
  if (right === "denied") return found(undefined, "ref.denied")
  if (right === "awaiting-snapshot") return found(undefined, "state.loading")
  const base = refQuery(attribute, entry, rowScope, "", record)
  return base.state === "query"
    ? found(base)
    : found(undefined, "ref.unknownScope")
}

type OpenQuery = Extract<RefQuery, { state: "query" }>

/** The right to read the target of a reference, where a row narrows it too. */
export const useTargetRight = (
  entry: CatalogEntry,
  attribute: CatalogEntryAttribute,
  rowScope: RowScope | null | undefined
): CanAnswer =>
  // Скоуп рядка уточнює право лише там, де ціль ним і звужено.
  useCan("read", `${entry.kind}.${entry.name}`, {
    scope: sharedScope(attribute, entry, rowScope),
  })

interface MatchesProps extends Omit<RefMatchesProps, "children" | "actions"> {
  /** Whether the list ends with the actions that open the windows. */
  actions: boolean
  /** The input of the field: the focus returns there from the list. */
  input: RefObject<HTMLInputElement | null>
  /** What `Enter` in the input does while the matches could not be read. */
  retry: RefObject<(() => void) | null>
}

const Matches = ({ input, retry, ...props }: MatchesProps): ReactElement =>
  createElement(RefMatches, {
    ...props,
    children: (found) =>
      createElement(MatchList, { ...props, input, retry, found }),
  })

export function Said(props: { said: MessageKey }) {
  return useTexts().message(props.said)
}

function Found({
  attribute,
  entry,
  rowScope,
  record,
  actions,
  text: typed,
  base,
  closed,
  children,
}: RefMatchesProps & {
  /** `undefined` — nothing is read, and {@link closed} tells why. */
  base: OpenQuery | undefined
  closed: MessageKey | undefined
}): ReactNode {
  const text = typed.trim()
  const foundByText = useFoundByText()(entry, text)
  const titleOfRow = useRefTitle()
  /** Текст, який стоїть в умові вигляду; перший вигляд — без тексту. */
  const [sent, setSent] = useState("")
  const judged = refQuery(attribute, entry, rowScope, text, record)
  const asked = refQuery(attribute, entry, rowScope, sent, record)
  const query = base && (asked.state === "query" ? asked : base)
  const reading = (
    { orderBy }: OpenQuery,
    one: OpenQuery["where"]
  ): UseRowsInput => ({
    object: `${entry.kind}.${entry.name}`,
    ...(one === undefined ? {} : { where: one }),
    orderBy,
    // Шукає сервер, хоч яка стратегія довідника: стратегія в поля одна.
    residency: "window",
    // На один більше за показані: край вигляду тоді каже, чи є ще збіги.
    pageSize: MATCHES_MAX + 1,
  })
  const [first] = useRowsEach(query ? [reading(query, query.where)] : [])
  // Тексту, якого база не зберігає, не шлемо: вигляд лишається чинним.
  const next = judged.state === "query" ? text : sent
  useEffect(() => {
    if (next === sent) return
    const timer = setTimeout(() => setSent(next), TYPING_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [next, sent])

  // Поки на чинний текст немає відповіді, не пропонується нічого: стрілка з
  // Enter вибрали б збіг попереднього тексту.
  const sending = judged.state === "query" && sent !== text
  // Скан — лише коли збігів за індексом менше, ніж показуємо, і лише за
  // чинним текстом.
  const rest = query?.rest
  const isScanned =
    rest !== undefined && first?.atEnd !== false && judged.state === "query"
  const scans = useScans(
    query && first && isScanned && !sending && isAnswered(first)
      ? [reading(query, rest)]
      : []
  )
  if (query === undefined || first === undefined)
    return children({
      ...{ rows: [], places: 0, said: closed },
      ...{ retry: undefined, isClosed: true },
    })
  const scan = scans?.[0]
  const result = joinMatches(first, isScanned ? scan : "needless")
  // Складу вигляду поле не довіряє: рядок, що вийшов із фільтра, стоїть у
  // ньому й далі.
  const offerable = refRowTest(attribute, entry, rowScope, record)
  // Місце пункту — місце рядка у вигляді, разом із відсіяними: підсвітка
  // тримає місце, тож зсув віддав би її й `Enter` іншому рядку.
  // До відсіву: місця збігів і дій від нього не залежать.
  const places =
    judged.state === "query" && !sending
      ? result.rows.slice(0, MATCHES_MAX)
      : []
  const rows = places.flatMap((row, index) =>
    offerable(row) ? [{ row, index }] : []
  )

  // Прочитане могло відсіятися все: «нічого немає» тоді було б неправдою.
  const isPart =
    result.status === "ready" &&
    (result.isCut || query.isPart === true || result.rows.length > MATCHES_MAX)
  const part = actions ? "ref.partOrPick" : "ref.part"
  let said: MessageKey | undefined
  if (first.status === "purged") said = "state.purged"
  else if (judged.state === "noMatches") said = "ref.noMatches"
  else if (sending) said = "state.loading"
  else if (result.status === "error") said = "ref.failed"
  // Перші вже видно, а скан іще триває.
  else if (result.status !== "ready") said = "state.loading"
  else if (rows.length > 0) said = isPart ? part : undefined
  else said = isPart ? part : "ref.noMatches"

  const { refresh } = first.status === "error" || !scan ? first : scan
  return children({
    rows: rows.map(({ row, index }) => ({
      ...{ key: row.key, index },
      label: titleOfRow(row, entry) ?? "",
      note: foundByText(row),
    })),
    places: places.length,
    said,
    retry: said === "ref.failed" ? refresh : undefined,
    isClosed: false,
  })
}

/** The matches as the list of a combobox. */
function MatchList(props: MatchesProps & { found: RefFound }): ReactElement {
  const { attribute, entry, rowScope, actions, input, found } = props
  const { said, retry: again } = found
  const { retry } = props
  useEffect(() => {
    if (again === undefined) return
    retry.current = again
    return () => {
      retry.current = null
    }
  }, [again, retry])
  const status = createElement(
    ComboboxStatus,
    null,
    said === undefined ? null : createElement(Said, { said }),
    again === undefined
      ? null
      : createElement(Retry, {
          retry: () => {
            // Кнопка зникає разом зі збоєм, і фокус упав би на `body`.
            input.current?.focus()
            again()
          },
        })
  )
  if (found.isClosed) return status
  return createElement(
    Fragment,
    null,
    status,
    createElement(
      ComboboxList,
      {
        items: found.rows.map(({ key, label, note, index }) => ({
          ...{ value: key, label, note, index },
        })),
      },
      // Не раніше за відповідь: збіги, що стали над діями, зсунули б їх, і
      // натиск на дію вибрав би чужий рядок.
      actions && said !== "state.loading"
        ? createElement(RefActions, {
            ...{ attribute, entry, rowScope, text: props.text.trim() },
            from: found.places,
          })
        : null
    )
  )
}

export function Retry(props: { retry: () => void }) {
  const { message } = useTexts()
  return createElement(
    Button,
    { onClick: props.retry },
    message("action.retry")
  )
}
