import { useEffect, useLayoutEffect, useRef, useState } from "react"
import type { CommandError } from "simetra/model"
import { fieldKind, type MessageKey } from "simetra/ui/model"
import { useTimeZone } from "../catalog"
import type { FieldColumn } from "../fields"
import { inputRefusalText } from "../fields/input-refusal"
import { TYPING_PAUSE_MS } from "../fields/ref-field"
import type { RowScope } from "../fields/ref-search"
import { useAskedAddress } from "../list/asked-address"
import {
  draftOf,
  hasItems,
  isDay,
  judgeDraft,
  useEditableKinds,
  withRefusal,
  type ConditionDraft,
} from "../list/condition-draft"
import {
  conditionKind,
  type ConditionKind,
  type ListCondition,
} from "../list/list-address"

export type Conditions = ReadonlyMap<string, ListCondition>

/** What a table tells of its filter. */
export interface FilterOfTable {
  /** The columns a condition is offered for. */
  columns: readonly FieldColumn[]
  /** Every column an address may name. */
  known: readonly FieldColumn[]
  titleOf(this: void, column: FieldColumn): string
  /** The conditions in force. */
  filter: Conditions
  /** The scope a reference is picked in; `null` — in any. */
  rowScope: RowScope | null
  /** What of these conditions would be in force all together. */
  judge(this: void, filter: Conditions): Conditions
  /**
   * Gets a change of the filter in force, never a filter of its own; the promise
   * gives the filter once the address has settled.
   */
  onFilter(
    this: void,
    change: (filter: Conditions) => Conditions,
    how: { replace: boolean }
  ): Promise<Conditions> | void
  /** What else of the address makes an entry of the history, as text. */
  entry?: string | undefined
}

/** One condition as the person sees it; in force — only what is judged good. */
export interface ConditionLine {
  readonly name: string
  readonly kind: ConditionKind
  readonly draft: ConditionDraft
  /** What the editors have refused, by the editor. */
  readonly refused: ReadonlyMap<string, CommandError>
  /** `false` — dates of the period are typed and not given yet. */
  readonly isReady: boolean
  /** Changed by the person and not sent to the address yet. */
  readonly isTouched: boolean
  /** The condition of the address the line stands for; `""` — none. */
  readonly at: string
  /** Why the value does not act; the person has gone on from it. */
  readonly refusal?: MessageKey | undefined
}

export interface LiveConditions {
  lines: readonly ConditionLine[]
  add(this: void, column: FieldColumn): void
  remove(this: void, name: string): void
  setKind(this: void, name: string, kind: ConditionKind): void
  change(this: void, name: string, part: Partial<ConditionDraft>): void
  onRefused(
    this: void,
    name: string,
    editor: string,
    error: CommandError | undefined
  ): void
  onReady(this: void, name: string, ready: boolean): void
  /** The person has gone on from the value: says why it does not act. */
  tell(this: void, name: string): void
  /** Sends what waits for the pause. */
  send(this: void): void
  reset(this: void): void
}

const wordsOf = (error: CommandError): MessageKey =>
  inputRefusalText(error) ?? "filter.refused"

const NOTHING: ReadonlyMap<string, CommandError> = new Map()

const keyOf = (condition: ListCondition | undefined): string =>
  condition === undefined ? "" : JSON.stringify(condition)

/** Той самий відбір — той самий текст, хоч у якому порядку стоять поля. */
const textOf = (filter: Conditions): string =>
  JSON.stringify([...filter].sort(([a], [b]) => (a < b ? -1 : 1)))

const filterOf = (text: string) =>
  new Map(JSON.parse(text) as [string, ListCondition][])

const changed = (
  filter: Conditions,
  patch: ReadonlyMap<string, ListCondition | undefined>
): Conditions => {
  const next = new Map(filter)
  for (const [name, condition] of patch)
    if (condition === undefined) next.delete(name)
    else next.set(name, condition)
  return next
}

const shownLine = (name: string, condition: ListCondition): ConditionLine => ({
  name,
  kind: conditionKind(condition),
  draft: draftOf(condition),
  refused: NOTHING,
  isReady: true,
  isTouched: false,
  at: keyOf(condition),
})

/**
 * The lines after the filter in force. Typed and not sent stays; the rest shows
 * what the address says, and a line whose condition is gone goes with it.
 */
function followed(
  lines: readonly ConditionLine[],
  filter: Conditions
): readonly ConditionLine[] {
  const next = lines.flatMap((line) => {
    const condition = filter.get(line.name)
    const at = keyOf(condition)
    if (at === line.at) return [line]
    if (line.isTouched || !line.isReady) return [{ ...line, at }]
    // Недописане тут — пошук значення: вибрані вже послано, тож вони чужі.
    const { refused } = line
    if (condition !== undefined)
      return [{ ...shownLine(line.name, condition), refused }]
    return refused.size === 0
      ? []
      : [{ ...line, at, draft: draftOf(undefined) }]
  })
  const added = [...filter].filter(
    ([name]) => !lines.some((line) => line.name === name)
  )
  return added.length === 0 &&
    next.length === lines.length &&
    next.every((line, i) => line === lines[i])
    ? lines
    : [...next, ...added.map((one) => shownLine(...one))]
}

/** Чи кожна літера — ще не значення: решту полів віддає вже завершений вибір. */
const isTyped = (column: FieldColumn, kind: ConditionKind): boolean =>
  !hasItems(kind) &&
  !(kind === "range" && isDay(column)) &&
  ["text", "longText", "integer", "decimal", "date"].includes(
    fieldKind(column.attribute)
  )

/**
 * The conditions of a table that act while the person enters them. A choice goes
 * to the address at once, what is typed — after a pause, and nothing that the
 * read would refuse. The address is the truth: a line nobody is editing follows
 * it, and one being edited is never taken away by it.
 */
export function useLiveConditions(props: FilterOfTable): LiveConditions {
  const { filter, known } = props
  const timezone = useTimeZone()
  const kindsOf = useEditableKinds()
  /** Скільки разів адресу змінив хтось інший, відколи вікно стоїть. */
  const [others, setOthers] = useState(0)
  const other = () => setOthers((n) => n + 1)
  // Лік, а не саме значення: дата, що пішла й вернулась, — теж чужий запис.
  const [entry, setEntry] = useState(props.entry)
  if (props.entry !== entry) {
    setEntry(props.entry)
    other()
  }
  const asked = useAskedAddress(textOf(filter), {
    onOther: other,
    onOvertaken: other,
  })
  const [lines, setLines] = useState<readonly ConditionLine[]>(() =>
    followed([], filter)
  )
  // Доки своє ще в дорозі, адреса каже старе: рядок пішов би за ним назад.
  const shown = asked.isWaiting ? lines : followed(lines, filter)
  if (shown !== lines) setLines(shown)

  // Вихід із поля й закриття йдуть одним ходом, раніше за рендер: кожна дія
  // бере рядки звідси, а не зі стану.
  const now = useRef(shown)
  useLayoutEffect(() => {
    now.current = shown
  }, [shown])
  const write = (next: readonly ConditionLine[]) => {
    now.current = next
    setLines(next)
  }
  const edit = (
    name: string,
    part: (line: ConditionLine) => Partial<ConditionLine>
  ) =>
    write(
      now.current.map((line) =>
        line.name === name ? { ...line, ...part(line) } : line
      )
    )
  const columnOf = (name: string) => known.find((one) => one.name === name)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  /** Запис історії, який зробило це вікно; решта — чужі. */
  const own = useRef<number>(undefined)

  const go = (wanted: Conditions, change: (filter: Conditions) => Conditions) =>
    asked.ask(textOf(wanted), () => {
      const replace = own.current === others
      own.current = others
      return props.onFilter(change, { replace })?.then(textOf)
    })

  /** Зміна називає лише рядки, яких торкнулись: решту вже міг змінити хтось інший. */
  const send = (gone?: string) => {
    clearTimeout(timer.current)
    const patch = new Map<string, ListCondition | undefined>()
    if (gone !== undefined) patch.set(gone, undefined)
    let wanted = changed(filterOf(asked.last()), patch)
    const next = now.current.map((line) => {
      const column = columnOf(line.name)
      if (!line.isTouched || column === undefined) return line
      // Набране в пошуку значення — ще не частина умови «одне з».
      const refused = hasItems(line.kind) ? NOTHING : line.refused
      const said = judgeDraft(column, line.kind, line.draft, refused, timezone)
      if ("refusal" in said)
        // Слова про недописане чекають, доки людина піде з поля.
        return refused.size > 0 ? line : { ...line, refusal: said.refusal }
      const { condition } = said
      const tried = changed(wanted, new Map([[line.name, condition]]))
      if (condition !== undefined && props.judge(tried).size < tried.size)
        return { ...line, refusal: "filter.noRoom" as const }
      wanted = tried
      patch.set(line.name, condition)
      return {
        ...line,
        ...{ isTouched: false, at: keyOf(condition), refusal: undefined },
      }
    })
    write(next)
    if (patch.size > 0) go(wanted, (latest) => changed(latest, patch))
  }

  const latest = useRef(send)
  useLayoutEffect(() => {
    latest.current = send
  })
  // Придатне вже віддало закриття вікна (`beforeSettingsClose`), зокрема й тоді,
  // коли зникла сама таблиця.
  useEffect(() => () => clearTimeout(timer.current), [])

  return {
    lines: shown,
    add(column) {
      const [kind] = kindsOf(column)
      if (kind === undefined) return
      write([
        ...now.current,
        {
          ...{ name: column.name, kind, draft: draftOf(undefined) },
          ...{ refused: NOTHING, isReady: true, at: "" },
          isTouched: kind === "empty",
        },
      ])
      if (kind === "empty") latest.current()
    },
    remove(name) {
      write(now.current.filter((line) => line.name !== name))
      latest.current(name)
    },
    setKind(name, kind) {
      edit(name, () => ({
        ...{ kind, refused: NOTHING, isReady: true },
        ...{ isTouched: true, refusal: undefined },
      }))
      latest.current()
    },
    change(name, part) {
      edit(name, ({ draft, refused, refusal }) => ({
        draft: { ...draft, ...part },
        isTouched: true,
        // Слова про інше поле тієї самої умови лишаються: вона ще не діє.
        refusal: refused.size === 0 ? undefined : refusal,
      }))
      const line = now.current.find((one) => one.name === name)
      const column = columnOf(name)
      if (line === undefined || column === undefined) return
      if (!isTyped(column, line.kind)) return latest.current()
      clearTimeout(timer.current)
      timer.current = setTimeout(() => latest.current(), TYPING_PAUSE_MS)
    },
    onRefused: (name, editor, error) =>
      edit(name, ({ kind, refused }) => {
        // Поле посилання знімає й відмову судді, якої саме не давало: умова від
        // цього не подіє.
        if (error === undefined && !refused.has(editor)) return {}
        const [other] = withRefusal(refused, editor, undefined).values()
        // Набране без вибору поле віддає вже на виході, а не на літеру; з іншого
        // поля тієї самої умови людина вже пішла.
        const told = hasItems(kind) ? error : other
        return {
          refused: withRefusal(refused, editor, error),
          refusal: told && wordsOf(told),
        }
      }),
    onReady(name, isReady) {
      const line = now.current.find((one) => one.name === name)
      if (line !== undefined && line.isReady !== isReady)
        edit(name, () => ({ isReady }))
    },
    tell(name) {
      const line = now.current.find((one) => one.name === name)
      const [error] = line?.refused.values() ?? []
      if (error !== undefined) edit(name, () => ({ refusal: wordsOf(error) }))
    },
    send: () => latest.current(),
    reset() {
      clearTimeout(timer.current)
      write([])
      go(new Map(), () => new Map())
    },
  }
}
