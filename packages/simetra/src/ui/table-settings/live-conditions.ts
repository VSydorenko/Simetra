import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { fieldKind, type CommandError, type ConditionKind } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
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
import { conditionKind, type ListCondition } from "../list/list-address"
import type { ScreenField } from "../list/screen-choice"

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
  /** The fields over the table: each has its line, with a condition or without. */
  fields?: readonly ScreenField[] | undefined
  /** Also the chosen fields this place does not show: a change keeps them. */
  allFields?: readonly ScreenField[] | undefined
  /** The place leaves the column a field over the table. */
  mayHaveField?: ((this: void, column: FieldColumn) => boolean) | undefined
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
  /** Why these dates are not given; the picker says it itself while it is seen. */
  readonly unready?: MessageKey | undefined
  /** Changed by the person and not sent to the address yet. */
  readonly isTouched: boolean
  /** The condition of the address the line stands for; `""` — none. */
  readonly at: string
  /** Why the value does not act; the person has gone on from it. */
  readonly refusal?: MessageKey | undefined
  /** The kind the field over the table asks for; absent — it has no field. */
  readonly usual?: ConditionKind | undefined
  /** Another number — what is typed in the editors is given up: mount them anew. */
  readonly edition: number
}

export interface LiveConditions {
  lines: readonly ConditionLine[]
  add(this: void, column: FieldColumn): void
  /** Takes the condition away; the line of a field over the table stays empty. */
  remove(this: void, name: string): void
  /** Takes the condition away with its line: the field goes too. */
  drop(this: void, name: string): void
  setKind(this: void, name: string, kind: ConditionKind): void
  change(this: void, name: string, part: Partial<ConditionDraft>): void
  onRefused(
    this: void,
    name: string,
    editor: string,
    error: CommandError | undefined
  ): void
  onReady(this: void, name: string, ready: boolean, why?: MessageKey): void
  /** The person has gone on from the value: says why it does not act. */
  tell(this: void, name: string): void
  /** Sends what waits for the pause; `name` — the field that gives it. */
  send(this: void, name?: string): void
  reset(this: void): void
  /**
   * The person begins anew in the field, without a name — in the window or beside
   * it: the next change made there is an entry of the history of its own.
   */
  enter(this: void, name?: string): void
  /** The person has left the field: an empty one asks for its usual kind again. */
  leave(this: void, name: string): void
}

/** The key of the editors of a line: another one starts them anew. */
export const editorsKey = ({ kind, edition }: ConditionLine): string =>
  // «Одне з» і «крім» — ті самі поля: набране в пошуку лишається.
  `${hasItems(kind) ? "items" : kind} ${edition}`

/** The condition in force a line stands for. */
export const conditionAt = ({
  at,
}: ConditionLine): ListCondition | undefined =>
  at === "" ? undefined : (JSON.parse(at) as ListCondition)

/** Something is entered in the line, in force or not. */
export const isFilled = (line: ConditionLine): boolean =>
  !isIdle(line) || line.refusal !== undefined

/** What ties the editors of a value to its line. */
export const editorOf = (live: LiveConditions, line: ConditionLine) => ({
  ...{ kind: line.kind, draft: line.draft, refused: line.refused },
  change: (part: Partial<ConditionDraft>) => live.change(line.name, part),
  onRefused: (editor: string, error?: CommandError) =>
    live.onRefused(line.name, editor, error),
  onReady: (ready: boolean, why?: MessageKey) =>
    live.onReady(line.name, ready, why),
})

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

type KindByName = ReadonlyMap<string, ConditionKind>

const lineOf = (
  name: string,
  condition: ListCondition,
  usual: ConditionKind | undefined
): ConditionLine => ({
  ...blankLine(name, conditionKind(condition), usual),
  draft: draftOf(condition),
  at: keyOf(condition),
})

/** Рядок без умови: нечіпаний, тож сам адреси не змінить. */
const blankLine = (
  name: string,
  kind: ConditionKind,
  usual: ConditionKind | undefined,
  edition = 0
): ConditionLine => ({
  ...{ name, kind, usual, edition },
  draft: draftOf(undefined),
  refused: NOTHING,
  isReady: true,
  isTouched: false,
  at: "",
})

/** Ні умови, ні набраного: такий рядок стоїть лише заради свого поля. */
const isIdle = (line: ConditionLine): boolean =>
  line.at === "" && !line.isTouched && line.isReady && line.refused.size === 0

/** Поле дістало інший вид: порожнє питає вже його, а чинна умова лишається. */
function withUsual(
  line: ConditionLine,
  usual: ConditionKind | undefined
): ConditionLine {
  if (line.usual === usual) return line
  // Поле щойно з'явилось: вид картки, яку людина складає, лишається.
  return line.usual === undefined || usual === undefined
    ? { ...line, usual }
    : asUsual({ ...line, usual }, usual)
}

const asUsual = (line: ConditionLine, usual: ConditionKind): ConditionLine =>
  isIdle(line) && line.kind !== usual
    ? blankLine(line.name, usual, usual, line.edition)
    : line

/**
 * The lines after the filter in force. Typed and not sent stays; the rest shows
 * what the address says. A line whose condition is gone goes with it, and the
 * one of a field over the table stays empty.
 */
function followed(
  lines: readonly ConditionLine[],
  filter: Conditions,
  fields: KindByName
): readonly ConditionLine[] {
  const next = lines.flatMap((one) => {
    const usual = fields.get(one.name)
    const line = withUsual(one, usual)
    const condition = filter.get(line.name)
    const at = keyOf(condition)
    if (at === line.at) return [line]
    if (line.isTouched || !line.isReady) return [{ ...line, at }]
    // Недописане тут — пошук значення: вибрані вже послано, тож вони чужі.
    const { refused, refusal, edition } = line
    if (condition !== undefined) {
      const shown = { ...lineOf(line.name, condition, usual), edition }
      // В іншого виду інші редактори: відмова попередніх стояла б без кінця.
      const isSame = refused.size > 0 && hasItems(shown.kind)
      return [isSame ? { ...shown, refused, refusal } : shown]
    }
    if (refused.size > 0) return [{ ...line, at, draft: draftOf(undefined) }]
    return usual === undefined
      ? []
      : [blankLine(line.name, usual, usual, edition)]
  })
  const has = (name: string) => lines.some((line) => line.name === name)
  const added = [
    ...[...fields].flatMap(([name, kind]) =>
      has(name) || filter.has(name) ? [] : [blankLine(name, kind, kind)]
    ),
    ...[...filter].flatMap(([name, condition]) =>
      has(name) ? [] : [lineOf(name, condition, fields.get(name))]
    ),
  ]
  return added.length === 0 &&
    next.length === lines.length &&
    next.every((line, i) => line === lines[i])
    ? lines
    : [...next, ...added]
}

/** Ті самі рядки на тих самих місцях, але лише з чинним: без набраного. */
const settled = (
  lines: readonly ConditionLine[],
  filter: Conditions,
  fields: KindByName
): readonly ConditionLine[] =>
  followed(
    lines.flatMap(({ name, usual }) => {
      const condition = filter.get(name)
      if (condition !== undefined) return [lineOf(name, condition, usual)]
      return usual === undefined ? [] : [blankLine(name, usual, usual)]
    }),
    filter,
    fields
  )

/** Without a table to filter the hook holds nothing. */
const NO_FILTER: FilterOfTable = {
  ...{ columns: [], known: [], rowScope: null, filter: new Map() },
  titleOf: ({ name }) => name,
  judge: (filter) => filter,
  onFilter: () => {},
}

/** Рядок, з якого все прибрано: лишається тільки той, що має поле. */
const emptied = ({
  name,
  usual,
  edition,
}: ConditionLine): readonly ConditionLine[] =>
  usual === undefined ? [] : [blankLine(name, usual, usual, edition + 1)]

/** Чи кожна літера — ще не значення: решту полів віддає вже завершений вибір. */
const isTyped = (column: FieldColumn, kind: ConditionKind): boolean =>
  !hasItems(kind) &&
  !(kind === "range" && isDay(column)) &&
  ["text", "longText", "integer", "decimal", "date"].includes(
    fieldKind(column.attribute)
  )

/**
 * The conditions of a table that act while the person enters them, in a field
 * over the table or in the window: one owner for both. A choice goes
 * to the address at once, what is typed — after a pause, and nothing that the
 * read would refuse. The address is the truth: a line nobody is editing follows
 * it, and one being edited is never taken away by it.
 */
export function useLiveConditions(
  props: FilterOfTable = NO_FILTER,
  /** The window of the table is open: the conditions are edited there. */
  isOpen = false
): LiveConditions {
  const { filter, known } = props
  const fields: KindByName = new Map(
    props.fields?.map(({ column, kind }) => [column.name, kind])
  )
  const timezone = useTimeZone()
  const kindsOf = useEditableKinds()
  /** Скільки разів адресу змінив хтось інший. */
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
    followed([], filter, fields)
  )
  // Доки своє ще в дорозі, адреса каже старе: рядок пішов би за ним назад.
  const shown = asked.isWaiting ? lines : followed(lines, filter, fields)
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
  // Захід має кожне поле своє, а вікно — своє: натиск сусіда приходить раніше,
  // ніж поле віддає набране, тож запис веде той, хто шле, а не хто останній.
  const visits = useRef({ count: 0, window: 0, of: new Map<string, number>() })
  /** Поле, у якому людина зараз. */
  const visited = useRef<string>(undefined)
  const visitOf = (name: string | undefined): number => {
    const { window, of } = visits.current
    return isOpen || name === undefined ? window : (of.get(name) ?? window)
  }
  /** Останній запис історії, зроблений тут, і чий він. */
  const own = useRef<{ visit: number; others: number }>(undefined)

  const go = (
    wanted: Conditions,
    change: (filter: Conditions) => Conditions,
    visit: number
  ) =>
    asked.ask(textOf(wanted), () => {
      const last = own.current
      const replace = last?.visit === visit && last.others === others
      own.current = { visit, others }
      return props.onFilter(change, { replace })?.then(textOf)
    })

  /** Зміна називає лише рядки, яких торкнулись: решту вже міг змінити хтось інший. */
  const send = (visit: number, gone?: string) => {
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
    // Натиск деінде йде раніше за вихід із поля: свій вид вертається, коли
    // набране вже віддано.
    write(
      isOpen
        ? next
        : next.map((line) =>
            line.usual === undefined || line.name === visited.current
              ? line
              : asUsual(line, line.usual)
          )
    )
    if (patch.size > 0) go(wanted, (latest) => changed(latest, patch), visit)
  }

  const latest = useRef(send)
  useLayoutEffect(() => {
    latest.current = send
  })
  const sendBy = (name?: string, gone?: string) =>
    latest.current(visitOf(name), gone)
  const enter = (name?: string) => {
    const now = visits.current
    now.count += 1
    if (name === undefined) now.window = now.count
    else {
      now.of.set(name, now.count)
      visited.current = name
    }
  }
  // Умову редагує одне місце. Перехід віддає придатне, а решту відпускає:
  // недописане тримали редактори, яких уже немає. Картки без умови й без поля
  // йдуть разом із вікном.
  const wasOpen = useRef(isOpen)
  useLayoutEffect(() => {
    if (wasOpen.current === isOpen) return
    wasOpen.current = isOpen
    visited.current = undefined
    // Набране, з якого поле ще не вийшло, належить заходу того поля.
    const pending = now.current.find(({ isTouched }) => isTouched)?.name
    const { window, of } = visits.current
    latest.current(pending === undefined ? window : (of.get(pending) ?? window))
    enter()
    write(settled(now.current, filterOf(asked.last()), fields))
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
          ...blankLine(column.name, kind, undefined),
          isTouched: kind === "empty",
        },
      ])
      if (kind === "empty") sendBy(column.name)
    },
    remove(name) {
      write(
        now.current.flatMap((line) =>
          line.name === name ? emptied(line) : [line]
        )
      )
      sendBy(name, name)
    },
    drop(name) {
      write(now.current.filter((line) => line.name !== name))
      sendBy(name, name)
    },
    setKind(name, kind) {
      edit(name, () => ({
        ...{ kind, refused: NOTHING, isReady: true },
        ...{ isTouched: true, refusal: undefined },
      }))
      sendBy(name)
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
      if (!isTyped(column, line.kind)) return sendBy(name)
      clearTimeout(timer.current)
      const visit = visitOf(name)
      timer.current = setTimeout(() => latest.current(visit), TYPING_PAUSE_MS)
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
    onReady(name, isReady, unready) {
      const line = now.current.find((one) => one.name === name)
      if (
        line !== undefined &&
        (line.isReady !== isReady || line.unready !== unready)
      )
        edit(name, () => ({ isReady, unready }))
    },
    tell(name) {
      const line = now.current.find((one) => one.name === name)
      const [error] = line?.refused.values() ?? []
      if (error !== undefined) edit(name, () => ({ refusal: wordsOf(error) }))
    },
    send: sendBy,
    reset() {
      clearTimeout(timer.current)
      write(now.current.flatMap(emptied))
      go(new Map(), () => new Map(), visitOf(undefined))
    },
    enter,
    leave(name) {
      if (visited.current === name) visited.current = undefined
      const line = now.current.find((one) => one.name === name)
      if (line?.usual === undefined) return
      const next = asUsual(line, line.usual)
      if (next !== line) edit(name, () => next)
    },
  }
}
