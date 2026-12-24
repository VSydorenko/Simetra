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
  useRows,
  type CanAnswer,
  type RowView,
  type UseRowsResult,
} from "simetra/data/react"
import type { CatalogEntry, CatalogEntryAttribute } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useCatalogIndex, useSortLanguage } from "../catalog"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { Combobox, ComboboxList, ComboboxStatus } from "../primitives/combobox"
import type { FieldControl } from "../primitives/field"
import { refPresentation } from "./ref-presentation"
import {
  pickableTarget,
  refQuery,
  refRowTest,
  type RefQuery,
  type RowScope,
} from "./ref-search"

/** Пауза в наборі, після якої текст іде в умову запиту. */
const TYPING_PAUSE_MS = 250
/** Стільки сторінок поле дочитує саме на один текст, не знайшовши збігу. */
const OWN_PAGES = 2

export interface RefFieldProps extends FieldControl {
  attribute: CatalogEntryAttribute
  value: unknown
  onChange(value: string | null): void
  disabled?: boolean
  rowScope?: RowScope | null
  target?: RowView | null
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

/** Чинна відповідь переліку на вибір: чи цей ключ ще можна пропонувати. */
type Judge = RefObject<((key: string) => boolean) | null>

function RefPicker({
  entry,
  attribute,
  value,
  onChange,
  disabled,
  rowScope,
  target,
  ...control
}: Omit<RefFieldProps, "shown"> & { entry: CatalogEntry }): ReactElement {
  const object = `${entry.kind}.${entry.name}`
  const key = typeof value === "string" && value !== "" ? value : null
  // Скоуп рядка уточнює право лише там, де ціль ним і звужено.
  const right = useCan("read", object, {
    scope:
      attribute.ref?.crossScope !== true &&
      rowScope?.kind === entry.scopeKindName
        ? rowScope?.value
        : undefined,
  })
  const readable = right === "allowed" || right === "server-decides"
  // Підпис — лише з живого рядка: власної копії поле не тримає, бо вона
  // пережила б втрату доступу.
  const given = target != null && target.key === key ? target : undefined
  const card = useRow({
    object,
    id: given === undefined && readable ? key : null,
  })
  const label =
    key === null
      ? ""
      : // Видаленого рядка представлення не має, а порожнім поле не буває.
        refPresentation(given ?? card.row ?? null, entry) || key
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState<string | null>(null)
  const judge: Judge = useRef(null)
  return createElement(Combobox, {
    ...control,
    name: attribute.name,
    "data-field": attribute.name,
    disabled,
    value: key,
    text: typed ?? label,
    open,
    onOpenChange: (next) => {
      setOpen(next)
      if (!next) setTyped(null)
    },
    onType: setTyped,
    onChoose: (next) => {
      if (next === null) {
        // Колонка NOT NULL порожнього не вміщає: вибір лишається.
        if (attribute.notNull === true) return false
      } else if (judge.current?.(next) !== true) {
        return false
      }
      onChange(next)
      return true
    },
    // Вигляд цілі є, лише поки перелік відкрито.
    children: open
      ? createElement(Matches, {
          attribute,
          entry,
          rowScope,
          text: typed ?? "",
          right,
          judge,
        })
      : null,
  })
}

interface MatchesProps {
  attribute: CatalogEntryAttribute
  entry: CatalogEntry
  rowScope: RowScope | null | undefined
  text: string
  judge: Judge
}

function Matches({
  right,
  ...props
}: MatchesProps & { right: CanAnswer }): ReactElement {
  const said = (key: MessageKey) =>
    createElement(ComboboxStatus, null, createElement(Said, { said: key }))
  if (right === "denied") return said("ref.denied")
  if (right === "awaiting-snapshot") return said("state.loading")
  const base = refQuery(props.attribute, props.entry, props.rowScope, "")
  return base.state === "query"
    ? createElement(Found, { ...props, base })
    : said("ref.unknownScope")
}

function Said(props: { said: MessageKey }) {
  return useTexts().message(props.said)
}

function Found({
  attribute,
  entry,
  rowScope,
  text,
  judge,
  base,
}: MatchesProps & {
  base: Extract<RefQuery, { state: "query" }>
}): ReactElement {
  const language = useSortLanguage()
  /** `true` — перелік звужує поле само; `null` — ще не відомо. */
  const [local, setLocal] = useState<boolean | null>(null)
  /** Текст, який стоїть в умові вигляду. */
  const [sent, setSent] = useState("")
  const judged = refQuery(attribute, entry, rowScope, text)
  const asked =
    local === false ? refQuery(attribute, entry, rowScope, sent) : base
  const { where, orderBy } = asked.state === "query" ? asked : base
  const result = useRows({
    object: `${entry.kind}.${entry.name}`,
    where,
    orderBy,
  })
  // Судиться раз, за першою відповіддю без тексту: повну множину звужуємо в
  // пам'яті, бо умова з текстом перечитувала б її на кожен запит.
  if (local === null && result.status === "ready") {
    setLocal(result.strategy === "full" && result.truncated !== true)
  }
  // Тексту, якого колонка не вміщає, не шлемо: вигляд лишається чинним.
  const next = judged.state === "query" ? text : sent
  useEffect(() => {
    if (local !== false || next === sent) return
    const timer = setTimeout(() => setSent(next), TYPING_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [local, next, sent])

  // Складу вигляду поле не довіряє: рядок, що вийшов із фільтра, стоїть у
  // ньому й далі.
  const test =
    judged.state === "query"
      ? refRowTest(entry, judged.where, language)
      : () => false
  const rows = result.rows.filter(test)
  useLayoutEffect(() => {
    judge.current = (key) => result.rows.some((r) => r.key === key && test(r))
    return () => {
      judge.current = null
    }
  })

  const answered = local === true || (local === false && sent === text)
  const short =
    rows.length === 0 &&
    judged.state === "query" &&
    local === false &&
    sent === text &&
    result.status === "ready" &&
    result.atEnd === false
  const [pages, setPages] = useState<{
    text: string
    count: number
    from?: UseRowsResult
  }>({ text: "", count: 0 })
  const count = pages.text === sent ? pages.count : 0
  useEffect(() => {
    // Той самий знімок удруге нової сторінки не рахує.
    if (!short || count >= OWN_PAGES || pages.from === result) return
    // Наступним тактом: сповіщення про знімок приходить, поки його читання ще
    // стоїть у ядрі, а тоді `loadAfter` мовчки нічого не робить.
    const timer = setTimeout(() => {
      setPages({ text: sent, count: count + 1, from: result })
      result.loadAfter()
    })
    return () => clearTimeout(timer)
  }, [short, count, pages.from, result, sent])

  let said: MessageKey | undefined
  if (result.status === "purged") said = "state.purged"
  else if (result.status === "error") said = "ref.failed"
  else if (rows.length > 0) said = undefined
  else if (judged.state === "noMatches") said = "ref.noMatches"
  else if (!answered || result.status !== "ready") said = "state.loading"
  else if (result.atEnd !== false || local === true) said = "ref.noMatches"
  // Порожня сторінка знімка може не змінити, тож прихід другої не чекаємо.
  else if (count >= OWN_PAGES) said = "ref.refine"
  else said = "state.loading"

  return createElement(
    Fragment,
    null,
    createElement(
      ComboboxStatus,
      null,
      said === undefined ? null : createElement(Said, { said }),
      result.status === "error"
        ? createElement(Retry, { retry: result.refresh })
        : null
    ),
    createElement(ComboboxList, {
      items: rows.map((row) => ({
        value: row.key,
        label: refPresentation(row, entry),
      })),
    })
  )
}

function Retry(props: { retry: () => void }) {
  const { message } = useTexts()
  return createElement(
    Button,
    { onClick: props.retry },
    message("action.retry")
  )
}
