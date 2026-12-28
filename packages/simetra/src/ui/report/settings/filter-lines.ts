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
import { filterFields, reportCellAttribute, type Filter } from "simetra/model"
import { useCatalogIndex, useTimeZone } from "../../catalog"
import {
  ConditionForm,
  KIND_LABELS,
  useEditableKinds,
} from "../../list/condition-form"
import { ConditionText } from "../../list/condition-text"
import {
  conditionKind,
  type ConditionKind,
  type ListCondition,
} from "../../list/list-address"
import { useTexts } from "../../messages"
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
import type { FieldChoice, FieldChoices } from "./field-choice"
import { FieldWindow, wayText } from "./field-window"
import { RowButton } from "./setting-rows"
import { NamedSelect } from "./tab-parts"

/** One filter as a line: a field, a condition and its value. */
interface Line {
  readonly id: number
  /** None — the filter says more than one condition of one field. */
  readonly field?: string | undefined
  readonly filter?: ReportFilter | undefined
  readonly isOn: boolean
  /** The kind chosen while there is no value of it yet. */
  readonly kind?: ConditionKind | undefined
  /** What was entered of the other kinds: a kind chosen again brings it back. */
  readonly aside: ReadonlyMap<ConditionKind, ReportFilter>
}

export interface FilterLinesProps {
  readonly screen: ReportScreen
  readonly choices: FieldChoices
  readonly filters: readonly ReportFilter[]
  /** Switched off: they stay with their values and narrow nothing. */
  readonly off: readonly ReportFilter[]
  /** Fields that have a line also without a filter, in their order. */
  readonly fields?: readonly string[]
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
  const { screen, choices, fields = [], shown } = props
  const { entry, variant } = screen
  const { message } = useTexts()
  const timezone = useTimeZone()
  const catalog = useCatalogIndex()
  const kindsOf = useEditableKinds()
  const next = useRef(0)
  const lineOf = (line: Omit<Line, "id" | "aside">): Line => ({
    ...line,
    ...{ id: next.current++, aside: new Map() },
  })

  /** Поле чи показник колонкою форми умови; немає — за ним не відібрати. */
  const fieldOf = (id: string): ScreenField | undefined => {
    const attribute = entry.measures.some((one) => one.id === id)
      ? reportCellAttribute(id)
      : (filterAttribute({ report: entry, catalog }, id) ??
        choices.find({ field: id })?.attribute)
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

  const words = { title: screen.titleOf, message }
  const of = { report: entry, catalog }
  const titleOf = (id: string) => {
    const choice = choices.find({ field: id })
    const isDeclared = entry.fields.some((one) => one.id === id)
    return choice === undefined || isDeclared
      ? filterMember(of, id, words).title
      : wayText(choice)
  }
  const [isAdding, setAdding] = useState(false)
  const byField = useFilterChoices(choices, screen)

  return createElement(
    "div",
    { ref: list, className: "simetra-lines" },
    props.children,
    lines.map((line) => {
      const field = line.field === undefined ? undefined : fieldOf(line.field)
      const condition =
        line.filter && field && conditionOf(field, line.filter, timezone)
      const isSaid = line.filter === undefined || condition !== undefined
      const title =
        line.field !== undefined && field !== undefined && isSaid
          ? titleOf(line.field)
          : createElement(FilterText, {
              filter: line.filter!.where as Filter,
              fieldOf: (id) => ({
                ...filterMember(of, id, words),
                title: titleOf(id),
              }),
            })
      return createElement(FilterLine, {
        key: line.id,
        ...{ line, title, condition },
        field: isSaid ? field : undefined,
        onSwitch: () => change(line, { isOn: !line.isOn }),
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
        onRemove: () => remove(line),
        shown:
          shown === undefined || line.field === undefined || !isSaid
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
          refusalOf: ({ field }) =>
            field === undefined || fieldOf(field.field) !== undefined
              ? undefined
              : message("report.noFilterBy"),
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
  { entry, titleOf }: ReportScreen
): FieldChoices {
  const [made, setMade] = useState<{ of: FieldChoices; is: FieldChoices }>()
  if (made !== undefined && made.of === choices) return made.is
  const is: FieldChoices = {
    ...choices,
    roots: [
      ...choices.roots.filter(({ standard }) => standard !== "period"),
      ...entry.measures.map((one): FieldChoice => {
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

function FilterLine(props: {
  line: Line
  title: ReactNode
  field: ScreenField | undefined
  condition: ListCondition | undefined
  shown: { isOn: boolean; toggle(this: void): void } | undefined
  onSwitch(this: void): void
  onKind(this: void, kind: ConditionKind): void
  onCondition(this: void, condition: ListCondition): void
  onRemove(this: void): void
}): ReactElement {
  const { line, title, field, condition, shown } = props
  const { message } = useTexts()
  const id = useId()
  const kind =
    line.kind ??
    (condition === undefined ? field?.kinds[0] : conditionKind(condition))
  const column = field?.column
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
        "data-whole": field === undefined ? "" : undefined,
      },
      title
    ),
    column === undefined || kind === undefined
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
            options: field!.kinds.map((one) => ({
              value: one,
              label: message(KIND_LABELS[one]),
            })),
            value: kind,
            onChange: (next) => {
              const found = field!.kinds.find((one) => one === next)
              if (found !== undefined && found !== kind) props.onKind(found)
            },
          }),
          kind === "empty"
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
                    condition === undefined
                      ? message("value.notSelected")
                      : createElement(ConditionText, {
                          ...{ column, condition, rowScope: null },
                          isBare: true,
                        })
                  ),
                  createElement(ChevronDown, {
                    ...{ key: "glyph", size: "1em", "aria-hidden": true },
                  }),
                ],
                label: String(message("report.bound")),
                children: (close) =>
                  createElement(ConditionForm, {
                    key: kind,
                    ...{ columns: [column], titleOf: () => String(title) },
                    filter: new Map(
                      condition === undefined
                        ? []
                        : [[column.name, condition] as const]
                    ),
                    ...{ kind, rowScope: null },
                    onApply: (_, given) => {
                      close()
                      props.onCondition(given)
                    },
                  }),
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
    })
  )
}
