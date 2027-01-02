import { ChevronDown, Plus, X } from "lucide-react"
import {
  createElement,
  Fragment,
  useId,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import {
  filterFields,
  reportCellAttribute,
  type Filter,
  type ReportSettings,
} from "simetra/model"
import { useTimeZone } from "../../catalog"
import { KIND_LABELS, useEditableKinds } from "../../list/condition-draft"
import { ConditionForm } from "../../list/condition-form"
import { ConditionText } from "../../list/condition-text"
import {
  conditionKind,
  type ConditionKind,
  type ListCondition,
} from "../../list/list-address"
import { useTextOptions, useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { Popover } from "../../primitives/popover"
import { useRowFocus } from "../../primitives/row-focus"
import { FilterText } from "../filter-text"
import { filterAttribute, filterMember } from "../record-names"
import {
  conditionOf,
  enteredFilter,
  type ReportFilter,
  type ScreenField,
} from "../screen-filters"
import type { ReportScreen } from "../use-report-screen"
import { isThrough, type FieldChoice, type FieldChoices } from "./field-choice"
import { computedLimit } from "./field-refusal"
import { FieldWindow } from "./field-window"
import {
  asKind,
  MEASURE_KIND_NAMES,
  MEASURE_KINDS,
  measureCondition,
  measureFilter,
  MeasureForm,
  type MeasureCondition,
  type MeasureKind,
} from "./measure-filter"
import { RowButton } from "./setting-rows"
import { NamedSelect, useReportOf } from "./tab-parts"

/** One filter as a line: a field, a condition and its value. */
interface Line {
  readonly id: number
  /** None — the filter says more than one condition of one field. */
  readonly field?: string | undefined
  readonly filter?: ReportFilter | undefined
  readonly isOn: boolean
  /** The kind chosen while there is no value of it yet. */
  readonly kind?: ConditionKind | MeasureKind | undefined
  /** What was entered of the other kinds: a kind chosen again brings it back. */
  readonly aside: ReadonlyMap<ConditionKind | MeasureKind, ReportFilter>
}

export interface FilterLinesProps {
  readonly screen: ReportScreen
  readonly choices: FieldChoices
  /** The settings being entered: a new filter is judged against the whole of them. */
  readonly settings: ReportSettings
  readonly filters: readonly ReportFilter[]
  /** Switched off: they stay with their values and narrow nothing. */
  readonly off: readonly ReportFilter[]
  /** Fields that have a line also without a filter, in their order. */
  readonly fields?: readonly string[]
  /** Columns are not narrowed by a measure. */
  readonly withoutMeasures?: boolean
  /** What stands first: the period and what the place holds. */
  readonly children?: ReactNode
  onChange(
    this: void,
    filters: readonly ReportFilter[],
    off: readonly ReportFilter[],
    /** The field whose last line is taken away. */
    gone?: string
  ): void
  /** «On the screen» of a line; none where a filter has no place there. */
  readonly shown?: {
    has(this: void, field: string): boolean
    set(this: void, field: string, isOn: boolean): void
  }
}

/**
 * The filters of the whole report or of one table, a line each. A mark switches a
 * filter off without losing its value; another kind of condition keeps the values
 * of the others while the window is open.
 */
export function FilterLines(props: FilterLinesProps): ReactElement {
  const { screen, choices, settings, fields = [], shown } = props
  const { entry, variant } = screen
  const { message } = useTexts()
  const timezone = useTimeZone()
  const options = useTextOptions()
  const of = useReportOf(screen)
  const kindsOf = useEditableKinds()
  const next = useRef(0)
  const lineOf = (line: Omit<Line, "id" | "aside">): Line => ({
    ...line,
    ...{ id: next.current++, aside: new Map() },
  })

  const isMeasure = (id: string) => entry.measures.some((one) => one.id === id)
  /** Поле колонкою форми умови; немає — за ним не відібрати. */
  const fieldOf = (id: string): ScreenField | undefined => {
    const isDeclared = entry.fields.some((one) => one.id === id)
    // Шлях через закрите людині: умову видно словами, без вибору значення.
    const isOpen = isDeclared || choices.find({ field: id }) !== undefined
    const attribute = isOpen ? filterAttribute(of, id) : undefined
    if (attribute === undefined) return undefined
    const column = { name: id, attribute: { ...attribute, name: id } }
    const kinds = kindsOf(column)
    return kinds.length === 0 ? undefined : { column, kinds }
  }
  const [lines, setLines] = useState<readonly Line[]>(() => {
    const given = [
      ...props.filters.map((filter) => ({ filter, isOn: true })),
      ...props.off.map((filter) => ({ filter, isOn: false })),
    ].map(({ filter, isOn }) => {
      // «Крім» називає своє поле двічі: значення й порожнє.
      const [field, ...rest] = new Set(filterFields(filter.where as Filter))
      return lineOf({
        filter,
        isOn,
        field: rest.length === 0 ? field : undefined,
      })
    })
    const blank = fields
      .filter((field) => given.every((one) => one.field !== field))
      .map((field) => lineOf({ field, isOn: false }))
    // Поля екрана — у порядку екрана, решта — за ними.
    const at = ({ field }: Line) => {
      const place = field === undefined ? -1 : fields.indexOf(field)
      return place < 0 ? fields.length : place
    }
    return [...given, ...blank].sort((a, b) => at(a) - at(b))
  })
  const give = (now: readonly Line[], gone?: string) => {
    setLines(now)
    const of = (isOn: boolean) =>
      now.flatMap((one) =>
        one.isOn === isOn && one.filter !== undefined ? one.filter : []
      )
    props.onChange(of(true), of(false), gone)
  }
  const change = (line: Line, part: Partial<Line>) =>
    give(lines.map((one) => (one.id === line.id ? { ...one, ...part } : one)))

  const list = useRef<HTMLDivElement>(null)
  const keepFocus = useRowFocus(list, "line", '[data-action="add-filter"]')
  const remove = (line: Line) => {
    keepFocus(String(line.id), '[data-part="remove"]')
    const left = lines.filter(({ id }) => id !== line.id)
    const isLast = left.every(({ field }) => field !== line.field)
    give(left, isLast ? line.field : undefined)
  }

  const titleOf = (id: string) => {
    const { attribute, title } = filterMember(of, id, options)
    // Назву зниклого пам'ятає збережений варіант: два такі відбори не сплутати.
    return attribute === undefined ? (screen.nameOf(id) ?? title) : title
  }
  const isBehind = (id: string) => {
    const choice = choices.find({ field: id })
    return choice !== undefined && isThrough(choice)
  }
  const [isAdding, setAdding] = useState(false)
  const byField = useFilterChoices(
    choices,
    screen,
    props.withoutMeasures === true
  )
  /** Чому за полем тут не відібрати. */
  const refusalOf = ({ field }: FieldChoice): string | undefined => {
    if (field === undefined || isMeasure(field.field)) return undefined
    if (fieldOf(field.field) === undefined) return message("report.noFilterBy")
    // Значення ще не введене: суд межі рахує саме поле, а не умову.
    const where = { attribute: field.field, op: "isNull" as const }
    return computedLimit(
      settings,
      { ...settings, filters: [...(settings.filters ?? []), { where }] },
      field,
      message,
      of,
      options
    )
  }

  return createElement(
    "div",
    { ref: list, className: "simetra-lines" },
    props.children,
    lines.map((line) => {
      const shell = {
        ...{ key: line.id, line },
        onSwitch: () => change(line, { isOn: !line.isOn }),
        onRemove: () => remove(line),
      }
      if (line.field !== undefined && isMeasure(line.field)) {
        const measure = line.field
        const said = line.filter && measureCondition(line.filter)
        if (line.filter === undefined || said !== undefined)
          return createElement(MeasureLine, {
            ...{ ...shell, measure, said, title: titleOf(measure) },
            onKind(kind) {
              const aside = new Map(line.aside)
              if (said !== undefined) aside.set(said.kind, line.filter!)
              const same = said && asKind(said, kind)
              const filter =
                same === undefined
                  ? aside.get(kind)
                  : measureFilter(measure, same)
              change(line, { kind, aside, filter, isOn: filter !== undefined })
            },
            onNumbers(kind, numbers) {
              const filter = measureFilter(measure, { kind, numbers })
              if (filter !== undefined)
                change(line, { kind, filter, isOn: true })
            },
          })
      }
      const field = line.field === undefined ? undefined : fieldOf(line.field)
      // Ні відбору, ні форми для нього: полю не можна дати умови або його щойно
      // закрито людині. На екрані воно лишається, а показати тут нема чого.
      if (line.filter === undefined && field === undefined) return null
      const condition =
        line.filter && field && conditionOf(field, line.filter, timezone)
      const isSaid = line.filter === undefined || condition !== undefined
      const title =
        line.field !== undefined && field !== undefined && isSaid
          ? titleOf(line.field)
          : createElement(FilterText, {
              filter: line.filter!.where as Filter,
              fieldOf: (id) => ({
                ...filterMember(of, id, options),
                title: titleOf(id),
              }),
            })
      return createElement(FilterLine, {
        ...{ ...shell, title, condition },
        isThrough: line.field !== undefined && isBehind(line.field),
        field: isSaid ? field : undefined,
        onKind(kind) {
          const before = condition && conditionKind(condition)
          const aside = new Map(line.aside)
          if (before !== undefined) aside.set(before, line.filter!)
          const isList = (one: ConditionKind | undefined) =>
            one === "in" || one === "except"
          const items =
            condition === undefined
              ? undefined
              : "in" in condition
                ? condition.in
                : "except" in condition
                  ? condition.except
                  : undefined
          // Перелік лишається тим самим, хоч «одне з», хоч «крім».
          const same: ListCondition | undefined =
            kind === "empty"
              ? { empty: true }
              : items !== undefined && isList(kind)
                ? kind === "in"
                  ? { in: items }
                  : { except: items }
                : undefined
          const filter =
            same === undefined
              ? aside.get(kind)
              : entered(field!, same, shown !== undefined, variant, timezone)
          change(line, { kind, aside, filter, isOn: filter !== undefined })
        },
        onCondition(given) {
          const filter = entered(
            ...([
              field!,
              given,
              shown !== undefined,
              variant,
              timezone,
            ] as const)
          )
          if (filter !== undefined) change(line, { filter, isOn: true })
        },
        shown:
          shown === undefined ||
          line.field === undefined ||
          !isSaid ||
          // Показник серед швидких відборів не стоїть.
          isMeasure(line.field)
            ? undefined
            : {
                isOn: shown.has(line.field),
                toggle: () => shown.set(line.field!, !shown.has(line.field!)),
              },
      })
    }),
    createElement(
      "div",
      { className: "simetra-settings__add" },
      createElement(
        Button,
        { "data-action": "add-filter", onClick: () => setAdding(true) },
        createElement(Plus, { size: 14, "aria-hidden": true }),
        message("report.addFilter")
      )
    ),
    isAdding
      ? createElement(FieldWindow, {
          title: message("report.filterByField"),
          choices: byField,
          refusalOf,
          onTake: ({ field }) => {
            setLines([...lines, lineOf({ field: field!.field, isOn: false })])
            setAdding(false)
          },
          onClose: () => setAdding(false),
        })
      : null
  )
}

/** Те саме, що в варіанта, — його ж відбір: інший запис був би «Змінений». */
const entered = (
  field: ScreenField,
  condition: ListCondition,
  isShared: boolean,
  variant: ReportScreen["variant"],
  timezone: string
) =>
  enteredFilter(
    field,
    isShared
      ? { ...variant, screen: [field.column.name] }
      : { ...variant, screen: [] },
    condition,
    timezone
  )

/** Поля для відбору: без періоду, він у звіту один, і з показниками. */
function useFilterChoices(
  choices: FieldChoices,
  { entry, titleOf }: ReportScreen,
  isBare: boolean
): FieldChoices {
  const [made, setMade] = useState<{ of: FieldChoices; is: FieldChoices }>()
  if (made !== undefined && made.of === choices) return made.is
  const is: FieldChoices = {
    ...choices,
    roots: [
      ...choices.roots.filter(({ standard }) => standard !== "period"),
      ...(isBare ? [] : entry.measures).map((one): FieldChoice => {
        const title = titleOf(one)
        return {
          ...{ key: one.id, title, way: [title], isOpenable: false },
          ...{ field: { field: one.id } },
          attribute: reportCellAttribute(one.id),
        }
      }),
    ],
  }
  // Сталий для дерева: новий на кожен рендер був би іншим переліком.
  setMade({ of: choices, is })
  return is
}

interface ShellProps {
  readonly line: Line
  readonly title: ReactNode
  onSwitch(this: void): void
  onRemove(this: void): void
}

/** What every line has: the mark, the name, the condition with its value, «Remove». */
function LineShell(
  props: ShellProps & {
    /** The title stands for the whole filter: nothing to choose beside it. */
    isWhole?: boolean
    kinds: readonly { value: string; label: string }[]
    kind: string | undefined
    onKind(this: void, kind: string): void
    /** The value in words; none is chosen yet without it. */
    value: ReactNode
    /** Without a form the condition has no value to enter. */
    form: ((close: (this: void) => void) => ReactNode) | undefined
    shown?: { isOn: boolean; toggle(this: void): void } | undefined
    note?: string
  }
): ReactElement {
  const { line, title, isWhole = false, kinds, kind, form, shown, note } = props
  const { message } = useTexts()
  const id = useId()
  return createElement(
    "div",
    {
      ...{ className: "simetra-lines__line", "data-line": String(line.id) },
      ...{ "data-field-id": line.field, "data-on": line.isOn },
    },
    createElement(
      "label",
      { className: "simetra-report__mark" },
      createElement("input", {
        ...{ id, type: "checkbox", checked: line.isOn },
        // Вмикати ще нічого: рядок вмикає вибране значення.
        disabled: line.filter === undefined,
        onChange: props.onSwitch,
      })
    ),
    createElement(
      "label",
      {
        ...{ htmlFor: id, className: "simetra-lines__title" },
        "data-whole": isWhole ? "" : undefined,
      },
      title
    ),
    isWhole || kind === undefined
      ? null
      : createElement(
          Fragment,
          null,
          createElement(NamedSelect, {
            label: createElement(
              Fragment,
              null,
              `${message("filter.kind")}: `,
              title
            ),
            ...{ options: kinds, value: kind },
            onChange: (next) => {
              if (next !== null && next !== kind) props.onKind(next)
            },
          }),
          form === undefined
            ? createElement("span")
            : createElement(Popover, {
                trigger: [
                  createElement(
                    "span",
                    { key: "value", className: "simetra-report__value" },
                    createElement(
                      "span",
                      { className: "simetra-hidden-text" },
                      title,
                      ": "
                    ),
                    props.value ?? message("value.notSelected")
                  ),
                  createElement(ChevronDown, {
                    ...{ key: "glyph", size: "1em", "aria-hidden": true },
                  }),
                ],
                label: message("report.bound"),
                children: form,
              })
        ),
    shown === undefined
      ? null
      : createElement(
          "label",
          { className: "simetra-settings__check" },
          createElement("input", {
            ...{ type: "checkbox", checked: shown.isOn },
            onChange: shown.toggle,
          }),
          message("report.onScreen"),
          createElement(
            "span",
            { className: "simetra-hidden-text" },
            ": ",
            title
          )
        ),
    createElement(RowButton, {
      ...{ part: "remove", words: message("action.remove"), of: title },
      ...{ glyph: X, onClick: props.onRemove },
    }),
    note === undefined
      ? null
      : createElement("p", { className: "simetra-lines__note" }, note)
  )
}

function FilterLine(
  props: ShellProps & {
    field: ScreenField | undefined
    /** An attribute behind a reference: the row it stands in may be closed. */
    isThrough: boolean
    condition: ListCondition | undefined
    shown: { isOn: boolean; toggle(this: void): void } | undefined
    onKind(this: void, kind: ConditionKind): void
    onCondition(this: void, condition: ListCondition): void
  }
): ReactElement {
  const { field, isThrough, condition, onKind, onCondition, ...shell } = props
  const { message } = useTexts()
  const kinds = field?.kinds ?? []
  const kind =
    kinds.find((one) => one === shell.line.kind) ??
    (condition === undefined ? kinds[0] : conditionKind(condition))
  const column = field?.column
  return createElement(LineShell, {
    ...{ ...shell, kind, isWhole: column === undefined },
    kinds: kinds.map((one) => ({
      ...{ value: one, label: message(KIND_LABELS[one]) },
    })),
    onKind(next) {
      const found = kinds.find((one) => one === next)
      if (found !== undefined) onKind(found)
    },
    // Чого людина не бачить, того й «крім» не пропустить: підсумок менший за повний.
    ...(isThrough && kind === "except"
      ? { note: message("report.closedLeftOut") }
      : {}),
    value:
      condition &&
      column &&
      createElement(ConditionText, {
        ...{ column, condition, rowScope: null, isBare: true },
      }),
    form:
      column === undefined || kind === undefined || kind === "empty"
        ? undefined
        : (close) =>
            createElement(ConditionForm, {
              key: kind,
              columns: [column],
              titleOf: () => String(shell.title),
              filter: new Map(
                condition === undefined
                  ? []
                  : [[column.name, condition] as const]
              ),
              ...{ kind, rowScope: null },
              onApply: (_, given) => {
                close()
                onCondition(given)
              },
            }),
  })
}

/** A measure compared with a number: it judges the rows after they are summed. */
function MeasureLine(
  props: Omit<ShellProps, "title"> & {
    title: string
    measure: string
    said: MeasureCondition | undefined
    onKind(this: void, kind: MeasureKind): void
    onNumbers(this: void, kind: MeasureKind, numbers: readonly string[]): void
  }
): ReactElement {
  const { measure, said, onKind, onNumbers, ...shell } = props
  const { message } = useTexts()
  const kind =
    MEASURE_KIND_NAMES.find((one) => one === shell.line.kind) ??
    said?.kind ??
    "gt"
  const column = { name: measure, attribute: reportCellAttribute(measure) }
  const [from, to] = said?.numbers ?? []
  return createElement(LineShell, {
    ...{ ...shell, kind },
    kinds: MEASURE_KIND_NAMES.map((one) => ({
      ...{ value: one, label: message(MEASURE_KINDS[one]) },
    })),
    onKind(next) {
      const found = MEASURE_KIND_NAMES.find((one) => one === next)
      if (found !== undefined) onKind(found)
    },
    value:
      said &&
      createElement(ConditionText, {
        column,
        condition: kind === "range" ? { from, to } : { eq: from },
        ...{ rowScope: null, isBare: true },
      }),
    form: (close) =>
      createElement(MeasureForm, {
        ...{ key: kind, measure, kind, title: shell.title },
        numbers: said?.numbers ?? [],
        onApply: (numbers) => {
          close()
          onNumbers(kind, numbers)
        },
      }),
    note: message("report.totalsAll"),
  })
}
