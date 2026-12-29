import { Plus, X } from "lucide-react"
import {
  createElement,
  Fragment,
  useId,
  useRef,
  type ReactElement,
} from "react"
import {
  reportNodeFields,
  reportNodePath,
  reportStandardFieldOf,
  type CatalogEntryAttribute,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { Select } from "../../primitives/select"
import { Tabs } from "../../primitives/tabs"
import { filterAttribute } from "../record-names"
import type { FieldChoices } from "./field-choice"
import { FilterLines } from "./filter-lines"
import { RulesTab, type RulePending, type RuleStart } from "./rules-tab"
import {
  measuresOf,
  rulesOf,
  setFieldOwn,
  setParts,
  type FieldOwn,
  type Order,
} from "./settings-draft"
import { useMemberTitles, type SettingsTabProps } from "./settings-tabs"
import { structureWithout, type StructureItem } from "./structure"
import { Note, PlaceRefusal, Refusals, useReportOf } from "./tab-parts"

/*
 * Своє в полі: відбір, порядок і оформлення. Чого поле не має, те діє від списку
 * чи таблиці.
 */

export type FieldItem = Extract<StructureItem, { kind: "field" }>

export const FIELD_TABS = ["filters", "order", "format"] as const

/** Не порожнє: порожнє значення список показує як невибране. */
const INHERITED = "inherited"

const TIMES: readonly string[] = ["Date", "DateTime"]

/** Слова порядку за самим полем: час, назва чи число. */
function ownWords(
  field: string,
  attribute: CatalogEntryAttribute | undefined
): readonly [asc: MessageKey, desc: MessageKey] {
  if (
    reportStandardFieldOf(field) !== undefined ||
    TIMES.includes(attribute?.type ?? "")
  )
    return ["report.timeAsc", "report.timeDesc"]
  return attribute === undefined ||
    attribute.ref !== undefined ||
    attribute.pair !== undefined ||
    attribute.type === "String" ||
    attribute.type === "Text"
    ? ["report.nameAsc", "report.nameDesc"]
    : ["report.selfAsc", "report.selfDesc"]
}

/** One choice of how the rows of the field stand; a longer order is said whole. */
function OrderChoice(
  props: Pick<SettingsTabProps, "screen"> & {
    item: FieldItem
    name: string
    titles: readonly string[]
    isTable: boolean
    onOrder(this: void, order: Order | undefined): void
  }
): ReactElement {
  const { screen, item, name, titles, isTable, onOrder } = props
  const { order = [] } = item.field
  const { message } = useTexts()
  const id = useId()
  const of = useReportOf(screen)
  const nameOf = useMemberTitles(screen)
  const fields = reportNodeFields(item.field)
  const found = new Map<string, { label: string; order: Order | undefined }>()
  const add = (by: string, direction: "asc" | "desc", label: string) =>
    found.set(`${by} ${direction}`, { label, order: [{ by, direction }] })
  found.set(INHERITED, {
    label: message(isTable ? "report.orderAsTable" : "report.orderAsList"),
    order: undefined,
  })
  // Рядок стоїть за всіма своїми полями: кількох самі слова порядку не різнять.
  fields.forEach(({ field }, i) => {
    // Назви — ті самі, що біля хрестиків і в дереві.
    const start = fields.length === 1 ? "" : `${titles[i]}: `
    const [asc, desc] = ownWords(field, filterAttribute(of, field))
    add(field, "asc", `${start}${message(asc)}`)
    add(field, "desc", `${start}${message(desc)}`)
  })
  // Колонок показник не впорядковує.
  if (item.side === "rows")
    for (const one of screen.entry.measures) {
      const title = { name: screen.titleOf(one) }
      add(one.id, "desc", message("report.moreFirst", title))
      add(one.id, "asc", message("report.lessFirst", title))
    }
  const value =
    order.map(({ by, direction }) => `${by} ${direction}`).join() || INHERITED
  if (!found.has(value))
    found.set(value, {
      label: order
        .map(
          ({ by, direction }) =>
            `${nameOf(by)} ${message(
              direction === "desc" ? "report.descending" : "report.ascending"
            )}`
        )
        .join(", "),
      order,
    })
  return createElement(
    "div",
    { className: "simetra-settings__choice" },
    createElement(
      "span",
      { id: `${id}-of` },
      message("report.orderOf", { name })
    ),
    createElement(Select, {
      "aria-labelledby": `${id}-of`,
      options: [...found].map(([key, { label }]) => ({ value: key, label })),
      value,
      onChange: (next) => next !== null && onOrder(found.get(next)!.order),
    })
  )
}

type FieldPaneProps = SettingsTabProps & {
  item: FieldItem
  name: string
  /** The titles of the fields of the row. */
  titles: readonly string[]
  refusal: string | undefined
  choices: FieldChoices
  tab: string
  onTab(this: void, tab: string): void
  /** Chooses another first field, or one more for the row. */
  onInsert(this: void, insert: "instead" | "beside"): void
  start: RuleStart | undefined
  onPending: RulePending
}

/** The fields of the row: the first one is replaced, the rest come and go. */
function FieldHead(
  props: Pick<
    FieldPaneProps,
    "draft" | "onChange" | "item" | "titles" | "onInsert"
  >
): ReactElement {
  const { draft, onChange, item, titles, onInsert } = props
  const { message } = useTexts()
  const [first, ...beside] = titles
  const isPeriod = reportStandardFieldOf(item.field.field) === "period"
  const remove =
    item.side === "cols" ? "report.removeBesideCols" : "report.removeBeside"
  const why = useId()
  const head = useRef<HTMLDivElement>(null)
  return createElement(
    Fragment,
    null,
    createElement(
      "div",
      { ref: head, className: "simetra-settings__head" },
      createElement("h3", null, `${message("report.fieldOf")}: ${first}`),
      createElement(
        Button,
        {
          ...{ variant: "ghost", "data-action": "replace" },
          onClick: () => onInsert("instead"),
        },
        message("report.replaceMore")
      ),
      (item.field.with ?? []).map(({ field }, i) =>
        createElement(
          "span",
          { key: field, className: "simetra-settings__beside" },
          beside[i],
          createElement(
            Button,
            {
              ...{ variant: "ghost", "data-part": "remove-beside" },
              "aria-label": message(remove, {
                name: beside[i]!,
              }),
              title: message(remove, { name: beside[i]! }),
              onClick() {
                onChange(
                  setParts(
                    draft,
                    structureWithout(draft.settings.parts, item, field)
                  )
                )
                // Кнопка зникає разом із полем: фокус лишається в тому самому рядку.
                head.current
                  ?.querySelector<HTMLElement>('[data-action="beside"]')
                  ?.focus()
              },
            },
            createElement(X, { size: 14, "aria-hidden": true })
          )
        )
      ),
      createElement(
        Button,
        {
          ...{ variant: "ghost", "data-action": "beside" },
          disabled: isPeriod,
          "aria-describedby": isPeriod ? why : undefined,
          onClick: () => onInsert("beside"),
        },
        createElement(Plus, { size: 14, "aria-hidden": true }),
        message(
          item.side === "cols" ? "report.besideCols" : "report.besideRows"
        )
      )
    ),
    isPeriod
      ? createElement(
          "p",
          { id: why, className: "simetra-settings__note" },
          message("report.pairPeriod")
        )
      : null
  )
}

/** A field: another one in its place, and what it has of its own. */
export function FieldPane(props: FieldPaneProps): ReactElement {
  const { screen, draft, refusals, onChange } = props
  const { item, name, refusal, choices, tab, onTab } = props
  const { message } = useTexts()
  const { filters = [], off = [] } = item.field
  const set = (own: FieldOwn) => onChange(setFieldOwn(draft, item, own))
  const at = ["parts", item.at, item.side, ...reportNodePath(item.node)]
  const inPlace = (of: string) =>
    refusals.filter(
      ({ path }) =>
        path[at.length] === of && at.every((step, i) => path[i] === step)
    )
  const refusalsOf = (of: string) =>
    createElement(Refusals, { refusals: inPlace(of), of: "parts" })
  const isSaid = FIELD_TABS.some((of) => inPlace(of).length > 0)
  return createElement(
    Fragment,
    null,
    createElement(FieldHead, props),
    createElement(PlaceRefusal, { text: isSaid ? undefined : refusal }),
    createElement(Tabs, {
      label: `${message("report.fieldOf")}: ${name}`,
      value: tab,
      onChange: onTab,
      items: [
        {
          ...{ id: "filters", title: message("report.filter") },
          content: createElement(
            Fragment,
            null,
            refusalsOf("filters"),
            createElement(Note, null, message("report.fieldFilters")),
            createElement(FilterLines, {
              ...{ screen, choices, filters, off },
              settings: draft.settings,
              withoutMeasures: item.side === "cols",
              onChange: (next, aside) =>
                set({ filters: [...next], off: [...aside] }),
            })
          ),
          mark: inPlace("filters")[0]?.text,
        },
        {
          ...{ id: "order", title: message("report.order") },
          content: createElement(
            Fragment,
            null,
            refusalsOf("order"),
            createElement(OrderChoice, {
              ...{ screen, item, name, titles: props.titles },
              isTable: draft.settings.parts[item.at]!.cols !== undefined,
              onOrder: (order) => set({ order: order && [...order] }),
            })
          ),
          mark: inPlace("order")[0]?.text,
        },
        {
          ...{ id: "format", title: message("report.rules") },
          content: createElement(RulesTab, {
            ...{
              screen,
              note: "report.placeRules",
              rules: rulesOf(item.field),
            },
            onRules: (rules) => set({ format: [...rules] }),
            measures: measuresOf(draft, item.at),
            ...{ start: props.start, onPending: props.onPending },
          }),
        },
      ],
    })
  )
}
