import { Plus } from "lucide-react"
import {
  createElement,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react"
import { isUnknownValue } from "simetra/data"
import { type CatalogEntrySection, type CommandError } from "simetra/model"
import {
  refusalPlaces,
  type CardWriteError,
  type DraftLine,
  type FormChange,
  type FormSection,
  type MessageKey,
  type OpenReason,
} from "simetra/ui/model"
import { useCatalogEntry } from "../catalog"
import {
  HostFieldEditor,
  RefView,
  isEnter,
  type FieldColumn,
  useLineTargets,
  type HostTarget,
  type RowScope,
} from "../fields"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import {
  MenuButton,
  MenuList,
  useMenuHandle,
  type MenuHandle,
  type MenuItem,
} from "../primitives/menu"
import { NoticeBand, stateTone } from "../primitives/notice"
import { RefusalText } from "../refusal"
import { toldWithoutPlace, useRefusalPlace } from "../refusal-place"
import { useReturnFocus } from "../return-focus"
import { MarkText, lineMarks, type LineMark } from "./line-marks"
import {
  NoLines,
  SectionBox,
  SectionTable,
  isEmptyValue,
  lineCellProps,
  columnId,
  requiredId,
  useColumnTitles,
  useTotalsFoot,
  WITH_END,
  type ChoiceProblemPlace,
  type ColumnTitles,
} from "./section-frame"
import { useSectionColumns, type RequiredColumns } from "./section-columns"
import type { CardReason } from "./refusal-reasons"
import { ValueBox } from "./value-box"

/** A control of the table by the line and its marker, never by its place. */
interface Spot {
  /** The key of the line; none — the control stands under the table. */
  readonly rowId?: string | undefined
  /** `field` — the editor of a column, `do` — a button, `action` — the menu. */
  readonly by: "field" | "do" | "action"
  readonly name: string
}

const ADD: Spot = { by: "do", name: "addLine" }
/** The button «…» of a line: its actions stand in the menu, outside the row. */
const menuOf = (rowId: string | undefined): Spot => ({
  rowId,
  by: "action",
  name: "more",
})

const rowKeyOf = (element: Element) =>
  element.closest<HTMLElement>("[data-line-key]")?.dataset.lineKey

function spotOf(element: Element): Spot | undefined {
  const marked = element.closest<HTMLElement>(
    "[data-field], [data-do], [data-action]"
  )
  if (marked === null) return undefined
  const { field, do: act, action } = marked.dataset
  const rowId = rowKeyOf(marked)
  if (field !== undefined) return { rowId, by: "field", name: field }
  return act !== undefined
    ? { rowId, by: "do", name: act }
    : { rowId, by: "action", name: action! }
}

const elementAt = (section: Element | null, { rowId, by, name }: Spot) =>
  [...(section?.querySelectorAll<HTMLElement>(`[data-${by}]`) ?? [])].find(
    (one) => one.dataset[by] === name && rowKeyOf(one) === rowId
  )

/**
 * Whether `Enter` belongs to the table: it was pressed in a one-line input of
 * a cell, and the input has no use of its own for it.
 */
// Перелік дозволеного: кнопка, перемикач, багаторядковий текст і пункт списку
// в порталі, чиї події React веде сюди ж, вживають Enter самі.
function isFreeEnter(event: KeyboardEvent): boolean {
  const { target, nativeEvent } = event
  return (
    isEnter(event) &&
    !(event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) &&
    // Затиснута клавіша додавала б рядок за рядком.
    !event.repeat &&
    !nativeEvent.defaultPrevented &&
    (target as Element).matches(
      'input[data-field]:not([type="checkbox"], [aria-expanded="true"])'
    )
  )
}

/** What a row of the table asks for; the same object in every frame. */
interface LineActs {
  enter(
    rowId: string,
    attribute: string,
    value: unknown,
    error?: CommandError,
    done?: boolean
  ): void
  /** The person completed what they typed in a cell. */
  commit(this: void): void
  /** The focus came into the cell of the column, or into a popup of its field. */
  stand(this: void, column: string): void
}

interface LineProps {
  section: string
  headingId: string
  columns: readonly FieldColumn[]
  /** The columns with an editor. */
  editable: ReadonlySet<string>
  line: DraftLine
  /** The place on the screen, from 1; it never goes to the server. */
  place: number
  errors: FormSection["lineErrors"][string] | undefined
  blocked: boolean
  rowScope: RowScope | null | undefined
  /** The values of the header the references of the line are narrowed by. */
  header: Readonly<Record<string, unknown>>
  /** The targets of the references by column. */
  targets: Readonly<Record<string, HostTarget | undefined>>
  acts: LineActs
  /** The menu with the actions of a line, one for the table. */
  menu: MenuHandle
  /** A narrow card shows the fields of the line, not its summary. */
  open: boolean
  /** Opens the line of a narrow card, or closes the open one. */
  toggle(this: void, rowId: string): void
  /** The refusal above the table is about this line. */
  refused: boolean
  /** The open reasons about the line and its cells, in the order of the form. */
  reasons: readonly OpenReason[]
  /** How the line differs from the one on the server, in a conflict. */
  mark: LineMark | undefined
  titles: ColumnTitles
  required: RequiredColumns
}

const NO_TARGETS: LineProps["targets"] = {}
const NO_REASONS: readonly OpenReason[] = []
/** Доки вибір колонок читається. */
const NO_COLUMNS: readonly FieldColumn[] = []

/** What the card sends the focus to; a new object — a new request. */
export interface LinesGoal {
  readonly section: string
  /** None — the table itself. */
  readonly rowId?: string | undefined
  /** None — the first editor of the line. */
  readonly column?: string | undefined
}

type ByName = Readonly<Record<string, unknown>>

const sameByName = (a: ByName, b: ByName) =>
  Object.keys({ ...a, ...b }).every((name) => a[name] === b[name])

/** The column of a reason about a cell; none — about the whole line. */
const columnOf = (place: OpenReason["place"]) =>
  place?.section === undefined ? undefined : place.field

/** Набір в одній клітинці малює один рядок: решта має ті самі властивості. */
const sameLine = (before: LineProps, after: LineProps) =>
  (Object.keys(after) as (keyof LineProps)[]).every((name) =>
    // Ці складає кожен кадр: порівнюється вміст, а не об'єкт.
    name === "targets" || name === "header"
      ? sameByName(before[name], after[name])
      : name === "reasons"
        ? before.reasons.length === after.reasons.length &&
          before.reasons.every((one, i) => one === after.reasons[i])
        : Object.is(before[name], after[name])
  )

const Line = memo(function Line(props: LineProps): ReactElement {
  const { section, headingId, columns, editable, line, place, menu } = props
  const { errors, blocked, rowScope, header, targets, acts, mark, titles } =
    props
  const { required, open, toggle, refused, reasons } = props
  const { message } = useTexts()
  const id = `${headingId}-${line.key}`
  const lead = columns[0]
  // Причина про весь рядок стоїть у першій колонці, а описує перше поле, у яке
  // можна стати: перша колонка редактора може не мати.
  const first = columns.find((column) => editable.has(column.name))
  const whole = reasons.filter(({ place }) => columnOf(place) === undefined)
  return createElement(
    "tr",
    {
      role: "row",
      "data-line-key": line.key,
      "data-open": open ? "" : undefined,
    },
    createElement(
      "th",
      { role: "rowheader", scope: "row", "aria-labelledby": id },
      createElement("span", { id }, place, createElement(MarkText, { mark })),
      // Лише вузька картка: на широкій кнопки немає ні на екрані, ні в Tab.
      createElement("button", {
        type: "button",
        "data-line-toggle": "",
        className: "simetra-card__line-toggle",
        "aria-expanded": open,
        "aria-labelledby": lead === undefined ? id : `${id} ${id}-lead`,
        onClick: ({ currentTarget }) => {
          // WebKit натиснутій кнопці фокуса не дає, а поле каже про недописане
          // лише тоді, коли фокус його лишив.
          currentTarget.focus()
          toggle(line.key)
        },
      })
    ),
    ...columns.map((column) => {
      const { name, attribute } = column
      const codec = errors?.[name]
      const own = [
        ...(codec === undefined ? [] : [{ index: -1, refusal: codec }]),
        ...reasons.filter(({ place }) => columnOf(place) === name),
      ]
      const said = column === lead ? [...whole, ...own] : own
      const errorIdOf = (of: string) => `${id}-${of}-error`
      // Невідоме цій версії значення поле видало б за порожнє; з відмовою воно —
      // недописане людиною.
      const edits =
        !blocked &&
        editable.has(name) &&
        (codec !== undefined || !isUnknownValue(line.values, name))
      const value = line.values[name]
      const target = targets[name]
      const view = createElement(RefView, {
        attribute,
        value,
        unknown: isUnknownValue(line.values, name),
        rowScope,
        target,
      })
      return createElement(
        "td",
        {
          ...lineCellProps(columns, column),
          // Подія React іде й зі спливного вікна поля: воно — теж ця клітинка.
          onFocus: () => acts.stand(name),
          id: column === lead ? `${id}-lead` : undefined,
          "data-label": titles[name],
          "data-required": required[name] === undefined ? undefined : "",
          "data-differs": mark?.fields.has(name) ? "" : undefined,
          // Недописане й невибране мають відмову: їх порожніми не названо.
          "data-empty":
            own.length === 0 && isEmptyValue(line.values, name)
              ? ""
              : undefined,
        },
        createElement(
          ValueBox,
          { attribute, view: !edits },
          edits
            ? createElement(HostFieldEditor, {
                id: `${id}-${name}`,
                name: `${section}.${line.key}.${name}`,
                "aria-labelledby": `${columnId(headingId, column)} ${id}`,
                "aria-describedby":
                  [
                    ...(said.length === 0 ? [] : [errorIdOf(name)]),
                    ...(column === first && column !== lead && whole.length > 0
                      ? [errorIdOf(lead!.name)]
                      : []),
                    ...(required[name] === undefined
                      ? []
                      : [requiredId(headingId, column)]),
                  ].join(" ") || undefined,
                "aria-required": required[name] === "save" || undefined,
                "aria-invalid": own.length === 0 ? undefined : true,
                attribute,
                value,
                rowScope,
                record: { values: line.values, header },
                target,
                onChange: (next, refused, done) =>
                  acts.enter(line.key, name, next, refused, done),
                onCommit: acts.commit,
              })
            : view
        ),
        // Підсумок згорнутого рядка. Поле лишається поруч: воно тримає
        // недописане. Показ стоїть у підсумку сам.
        edits
          ? createElement(
              "span",
              { className: "simetra-card__line-value" },
              view
            )
          : null,
        refused && column === lead
          ? createElement(
              "span",
              { "data-refused": "", className: "simetra-card__line-refused" },
              message("lines.refusedLine")
            )
          : null,
        // Згорнутий рядок самих причин не показує.
        reasons.length > 0 && column === lead
          ? createElement(
              "span",
              {
                "data-line-reasons": reasons.length,
                className: "simetra-card__line-refused",
              },
              message("card.reasons", { count: String(reasons.length) })
            )
          : null,
        said.length === 0
          ? null
          : createElement(
              "div",
              { id: errorIdOf(name), className: "simetra-field__error" },
              said.map(({ index, refusal }) =>
                createElement(
                  "div",
                  { key: index, "data-field-error": refusal.code },
                  createElement(RefusalText, {
                    error: own.some((one) => one.index === index)
                      ? refusal
                      : toldWithoutPlace(refusal),
                  })
                )
              )
            )
      )
    }),
    createElement(
      "td",
      { role: "cell", colSpan: WITH_END },
      blocked
        ? null
        : createElement(
            "div",
            { className: "simetra-card__line-actions" },
            createElement(MenuButton, {
              handle: menu,
              of: line.key,
              label: `${message("lines.actions")} ${place}`,
            })
          )
    )
  )
}, sameLine)

/**
 * The lines of a tabular section that are being entered: a view of one
 * {@link FormSection}. It holds no copy of the lines, so they leave the page in
 * the frame the state stops giving them. While the section is `blocked` it only
 * shows them and says why.
 */
export function LinesTable(props: {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  section: CatalogEntrySection
  shown: FormSection
  /** The columns the form names; without them — every one. */
  columns?: readonly string[] | undefined
  /** The columns the form shows without an editor. */
  readOnly?: readonly string[] | undefined
  /** The tab says the title of the section: the heading is for a reader only. */
  alone?: boolean
  /** Where the card tells that the choice of columns does not act. */
  problemAt: ChoiceProblemPlace
  /** What the user has to decide about the section, under its heading. */
  decision?: ReactNode
  /** What the refusal in `shown` left undone, said before it. */
  refusalLead: MessageKey | undefined
  /** The open reasons that stand in this table, in the order of the form. */
  reasons: readonly CardReason[]
  /** The refusal the {@link reasons} came with. */
  refusal: CardWriteError | undefined
  /** What has to take the focus. */
  goal: LinesGoal | undefined
  /** The scope of the record: it narrows the targets of the references. */
  rowScope: RowScope | null | undefined
  /** The working values of the header of the record. */
  header: Readonly<Record<string, unknown>>
  /**
   * `change` of the state on the screen: whether it was taken. The caller tells
   * what was not. `done` — the change is completed at once.
   */
  change(changes: readonly FormChange[], done?: boolean): boolean
  /** The person completed what they typed in a cell. */
  commit(this: void): void
}): ReactElement {
  const { object, section, shown, change, commit } = props
  const { reasons, refusal, goal } = props
  const { lines, blocked, lineErrors, error, server } = shown
  const marks = useMemo(
    () =>
      server?.read === true
        ? lineMarks(section, server.differences).mine
        : undefined,
    [section, server]
  )
  const { message } = useTexts()
  const headingId = useId()
  const entry = useCatalogEntry(object)
  const place = useRefusalPlace(entry, error)
  // Назва самої ТЧ уже стоїть над відмовою.
  const inside = refusalPlaces(error, entry).some(
    (at) => at.section !== undefined && (at.line ?? at.field) !== undefined
  )
  /** Колонка, у полі якої чи в його спливному вікні людина стоїть. */
  const [at, setAt] = useState<string>()
  /** Подія фокуса, яка пройшла крізь таблицю, і клітинка на її шляху. */
  const passing = useRef<{ column?: string; event?: Event }>({})
  // Чи лишила людина таблицю, `blur` не каже: спливне вікно стоїть у порталі.
  // `window` чує подію після React, тож своя вже позначена.
  useEffect(() => {
    const onFocusIn = (event: Event) => {
      if (passing.current.event !== event) setAt(undefined)
    }
    window.addEventListener("focusin", onFocusIn)
    return () => window.removeEventListener("focusin", onFocusIn)
  }, [])
  const choice = useSectionColumns(object, section, props.columns, {
    ...{ shown, reasons, readOnly: props.readOnly, at },
  })
  const { editable, required } = choice
  const isReading = choice.shown === undefined
  const columns = choice.shown ?? NO_COLUMNS
  // Картка складає скоуп щокадру: інший об'єкт перемалював би всі рядки.
  const { rowScope: given } = props
  const rowScope = useMemo(
    () => given,
    [given === null, given?.kind, given?.value]
  )
  // У рядок — лише значення шапки, за якими звужують його посилання: з усією
  // шапкою набір в іншому її полі перемалював би всі рядки.
  const header = Object.fromEntries(
    columns
      .flatMap(({ attribute }) => attribute.choice ?? [])
      .filter((condition) => condition.header === true)
      .map(({ from }) => [from, props.header[from]])
  )
  const targetOf = useLineTargets(columns, lines)
  // І схованих: причину про ТЧ каже назва колонки.
  const titles = useColumnTitles(object, section, choice.offered)
  const totals = useTotalsFoot(lines, lineErrors, columns, titles)
  const now = useRef({ change, commit, lines, name: section.name })
  useLayoutEffect(() => {
    now.current = { change, commit, lines, name: section.name }
  })

  /**
   * The open lines of a narrow card. A press leaves one; a line with a refused
   * cell stays open beside it, and stays so once corrected, until the next
   * press: a field must not vanish under the hand.
   */
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set())
  const refusedCells = Object.keys(lineErrors).filter(
    (rowId) => !opened.has(rowId)
  )
  // Рядки стоять, як їх послано: будь-яка правка знімає відмову.
  const refusedAt = refusalPlaces(error, entry).find(
    (at) => at.section === section.name && at.line !== undefined
  )
  const refusedLine =
    refusedAt?.line === undefined ? undefined : lines[refusedAt.line]?.key
  const [seen, setSeen] = useState<typeof error>(undefined)
  if (error !== seen) {
    setSeen(error)
    if (refusedLine !== undefined) setOpened(new Set([...opened, refusedLine]))
  } else if (refusedCells.length > 0)
    setOpened(new Set([...opened, ...refusedCells]))
  const byLine = new Map<string, OpenReason[]>()
  for (const { spot, reason } of reasons)
    if (spot?.rowId !== undefined)
      byLine.set(spot.rowId, [...(byLine.get(spot.rowId) ?? []), reason])
  const wholeSection = reasons.filter(({ spot }) => spot?.rowId === undefined)
  // Нова відмова розгортає лише рядок із першою причиною, решта — з позначкою:
  // усі відкриті рядки відсунули б підсумки за екран.
  const [told, setTold] = useState<CardWriteError>()
  if (refusal !== told) {
    setTold(refusal)
    const [firstLine] = byLine.keys()
    if (firstLine !== undefined) setOpened(new Set([...opened, firstLine]))
  }
  // Поле згорнутого рядка фокуса не візьме: спершу відкрити. Ціль, яка вже була,
  // коли таблиця стала наново, виконала попередня.
  const [asked, setAsked] = useState(goal)
  if (goal !== asked) {
    setAsked(goal)
    if (goal?.section === section.name && goal.rowId !== undefined)
      setOpened(new Set([...opened, goal.rowId]))
  }
  const reached = useRef(goal)
  const pressed = useRef<string>(undefined)
  const toggle = useCallback((rowId: string) => {
    pressed.current = rowId
    setOpened((before) => new Set(before.has(rowId) ? [] : [rowId]))
  }, [])

  const box = useRef<HTMLDivElement>(null)
  /** Куди стане фокус після дії над рядками; `added` — у новий рядок. */
  const next = useRef<Spot | "added">(undefined)
  /** Де стояв фокус, коли контрол зник; фокус тим часом на рамці таблиці. */
  const left = useRef<Spot>(undefined)
  const frame = () => box.current?.querySelector<HTMLElement>('[role="region"]')
  useLayoutEffect(() => {
    // Ціль дочекається таблиці: доки вибір колонок читається, стати нема куди.
    if (goal === reached.current || isReading) return
    reached.current = goal
    if (goal === undefined || goal.section !== section.name) return
    const { rowId } = goal
    const name = goal.column ?? columns.find((c) => editable.has(c.name))?.name
    const at =
      rowId === undefined
        ? frame()
        : elementAt(
            box.current,
            name === undefined ? menuOf(rowId) : { rowId, by: "field", name }
          )
    at?.focus()
    ;(at?.closest("td") ?? at)?.scrollIntoView?.({ block: "nearest" })
  })
  // Перед `useReturnFocus`: фокус іде одразу на місце, а не через рамку.
  useLayoutEffect(() => {
    const goal = next.current
    next.current = undefined
    const at = pressed.current
    pressed.current = undefined
    // Рядок вище згорнувся: натиснутий лишається на екрані.
    if (at !== undefined)
      [...(box.current?.querySelectorAll<HTMLElement>("[data-line-key]") ?? [])]
        .find((row) => row.dataset.lineKey === at)
        ?.scrollIntoView?.({ block: "nearest" })
    if (blocked !== undefined) return
    const added = goal === "added" ? lines.at(-1)?.key : undefined
    if (added !== undefined && !opened.has(added)) {
      // Поле згорнутого рядка фокуса не візьме: спершу відкрити, тоді стати.
      next.current = goal
      setOpened(new Set([added]))
      return
    }
    const back = left.current
    left.current = undefined
    if (goal !== undefined) {
      const first = columns.find(({ name }) => editable.has(name))
      const spot =
        goal !== "added"
          ? goal
          : first === undefined
            ? menuOf(lines.at(-1)?.key)
            : {
                rowId: lines.at(-1)?.key,
                by: "field" as const,
                name: first.name,
              }
      elementAt(box.current, spot)?.focus()
      // Хто за час збереження пішов деінде, там і лишається.
    } else if (back !== undefined && document.activeElement === frame())
      elementAt(box.current, back)?.focus()
  })
  const returnFocus = useReturnFocus((focused) => {
    const spot = spotOf(focused)
    return () => {
      left.current = spot
      return [frame()]
    }
  })

  const onFocus = (event: FocusEvent) => {
    returnFocus(event)
    // Рядок, у якому пишуть, відкрито й на широкій картці: коли телефон
    // повернуть, поле не сховається під рукою.
    const { field } = (event.target as HTMLElement).dataset
    const rowId = rowKeyOf(event.target)
    setAt(passing.current.column)
    passing.current = { event: event.nativeEvent }
    if (field !== undefined && rowId !== undefined)
      setOpened((before) => (before.has(rowId) ? before : new Set([rowId])))
  }

  // Номер — нове місце рядка; `turn` дає новий вузол: однакове двічі підряд
  // диктор інакше промовчав би.
  const [said, setSaid] = useState<{
    what: MessageKey
    line: number
    turn: number
  }>()

  const acts = useMemo<
    LineActs & {
      add(): void
      /** Moves the line one place up (`-1`) or down (`1`). */
      move(rowId: string, by: -1 | 1): void
      remove(rowId: string): void
    }
  >(() => {
    const edit = (one: LineEditOf, done?: boolean) =>
      now.current.change([{ section: now.current.name, ...one }], done)
    const told = (what: MessageKey, line: number, spot: Spot | "added") => {
      next.current = spot
      setSaid((before) => ({ what, line, turn: (before?.turn ?? 0) + 1 }))
    }
    return {
      add() {
        const { length } = now.current.lines
        if (edit({ type: "add" })) told("lines.added", length + 1, "added")
      },
      enter(rowId, attribute, value, refused, done) {
        edit(
          {
            type: "cell",
            rowId,
            attribute,
            value,
            ...(refused === undefined ? {} : { error: refused }),
          },
          done
        )
      },
      commit: () => now.current.commit(),
      stand: (column) => void (passing.current = { column }),
      move(rowId, by) {
        const rowIds = now.current.lines.map(({ key }) => key)
        const from = rowIds.indexOf(rowId)
        rowIds.splice(from, 1)
        rowIds.splice(from + by, 0, rowId)
        if (edit({ type: "order", rowIds }))
          told("lines.moved", from + by + 1, menuOf(rowId))
      },
      remove(rowId) {
        const { lines: before } = now.current
        const at = before.findIndex(({ key }) => key === rowId)
        const neighbour = before[at + 1] ?? before[at - 1]
        if (edit({ type: "remove", rowId }))
          told(
            "lines.removed",
            at + 1,
            neighbour === undefined ? ADD : menuOf(neighbour.key)
          )
      },
    }
  }, [])

  // Людина перейшла в інший контрол: повернення на рамку — вже її вибір.
  const onBlur = ({ relatedTarget }: FocusEvent) => {
    if (relatedTarget !== null) left.current = undefined
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (
      blocked !== undefined ||
      !isFreeEnter(event) ||
      rowKeyOf(event.target as Element) !== lines.at(-1)?.key
    )
      return
    // Рядок додано: форма навколо картки цим Enter не відправляється.
    event.preventDefault()
    acts.add()
  }

  const menu = useMenuHandle()
  const actionsOf = (rowId: string): readonly MenuItem[] => {
    const at = lines.findIndex(({ key }) => key === rowId)
    if (at === -1) return []
    return [
      {
        id: "lineUp",
        label: message("action.lineUp"),
        disabled: at === 0,
        onSelect: () => acts.move(rowId, -1),
      },
      {
        id: "lineDown",
        label: message("action.lineDown"),
        disabled: at === lines.length - 1,
        onSelect: () => acts.move(rowId, 1),
      },
      {
        id: "removeLine",
        label: message("action.removeLine"),
        onSelect: () => acts.remove(rowId),
      },
    ]
  }

  const foot = [
    lines.length > 0 ? null : createElement(NoLines, { key: "empty" }),
    blocked === undefined
      ? createElement(
          Button,
          {
            key: "add",
            variant: "ghost",
            "data-do": ADD.name,
            onClick: acts.add,
          },
          createElement(Plus, { size: "1em", "aria-hidden": true }),
          message("action.addLine")
        )
      : null,
    ...totals,
  ].filter((part) => part !== null)

  return createElement(
    SectionBox,
    {
      ...{ object, section, headingId, place: box },
      alone: props.alone,
      ...{ choice, problemAt: props.problemAt },
      ...{ onFocus, onBlur, onKeyDown },
      ...(server === undefined ? {} : { side: "mine" as const }),
    },
    props.decision ?? null,
    createElement(NoticeBand, {
      tone: error === undefined ? undefined : stateTone("failed"),
      code: error?.code,
      // Регіон стоїть завжди: диктор оголошує зміну наявного.
      children: createElement(
        "div",
        { "aria-live": "assertive" },
        error === undefined
          ? null
          : createElement(
              "span",
              { "data-section-error": error.code },
              props.refusalLead === undefined
                ? null
                : `${message(props.refusalLead)} `,
              inside ? `${place}: ` : null,
              createElement(RefusalText, {
                error: inside ? error : toldWithoutPlace(error),
              })
            )
      ),
    }),
    wholeSection.length === 0
      ? null
      : createElement(
          "div",
          { id: `${headingId}-reasons`, className: "simetra-field__error" },
          wholeSection.map(({ reason: { index, place, refusal: one } }) => {
            // Рядка форма не впізнала, а колонку відмова назвала.
            const named = titles[columnOf(place) ?? ""]
            return createElement(
              "div",
              { key: index, "data-section-error": one.code },
              named === undefined ? null : `${named}: `,
              createElement(RefusalText, {
                error: named === undefined ? toldWithoutPlace(one) : one,
              })
            )
          })
        ),
    createElement(
      "div",
      { "aria-live": "polite", className: "simetra-card__section-note" },
      blocked === undefined
        ? null
        : createElement(
            "span",
            { "data-blocked": blocked },
            message(`lines.${blocked}`)
          )
    ),
    createElement(
      "div",
      { "aria-live": "polite", className: "simetra-hidden-text" },
      said === undefined
        ? null
        : createElement(
            "span",
            { key: said.turn, "data-said": said.what },
            `${message(said.what)} ${said.line}`
          )
    ),
    createElement(
      SectionTable,
      {
        ...{ object, section, headingId, choice, entry: true },
        marked: marks !== undefined,
        controls:
          blocked === undefined && lines.length > 0 && editable.size > 0,
        foot,
        describedBy:
          wholeSection.length === 0 ? undefined : `${headingId}-reasons`,
      },
      lines.map((line, index) =>
        createElement(Line, {
          key: line.key,
          section: section.name,
          headingId,
          columns,
          editable,
          line,
          place: index + 1,
          menu,
          open: opened.has(line.key),
          toggle,
          refused: line.key === refusedLine,
          reasons: byLine.get(line.key) ?? NO_REASONS,
          errors: lineErrors[line.key],
          mark: marks?.get(line.key),
          titles,
          required,
          blocked: blocked !== undefined,
          rowScope,
          header,
          targets: targetsOf(columns, (column) =>
            targetOf(column, line.values)
          ),
          acts,
        })
      )
    ),
    blocked === undefined
      ? createElement(MenuList, { handle: menu, itemsOf: actionsOf })
      : null
  )
}

type LineEditOf =
  Extract<FormChange, { readonly section: string }> extends infer Change
    ? Change extends unknown
      ? Omit<Change, "section" | "field">
      : never
    : never

function targetsOf(
  columns: readonly FieldColumn[],
  targetOf: (column: FieldColumn) => HostTarget | undefined
): LineProps["targets"] {
  const found = columns.flatMap((column) => {
    const target = targetOf(column)
    return target === undefined ? [] : [[column.name, target] as const]
  })
  return found.length === 0 ? NO_TARGETS : Object.fromEntries(found)
}
