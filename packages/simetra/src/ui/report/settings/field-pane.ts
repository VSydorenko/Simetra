import { createElement, Fragment, useId, type ReactElement } from "react"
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
  type FieldOwn,
  type Order,
} from "./settings-draft"
import { useMemberTitles, type SettingsTabProps } from "./settings-tabs"
import type { StructureItem } from "./structure"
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
    isTable: boolean
    onOrder(this: void, order: Order | undefined): void
  }
): ReactElement {
  const { screen, item, name, isTable, onOrder } = props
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
  for (const { field } of fields) {
    const start = fields.length === 1 ? "" : `${nameOf(field)}: `
    const [asc, desc] = ownWords(field, filterAttribute(of, field))
    add(field, "asc", `${start}${message(asc)}`)
    add(field, "desc", `${start}${message(desc)}`)
  }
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

/** A field: another one in its place, and what it has of its own. */
export function FieldPane(
  props: SettingsTabProps & {
    item: FieldItem
    name: string
    refusal: string | undefined
    choices: FieldChoices
    tab: string
    onTab(this: void, tab: string): void
    onInsert(this: void): void
    start: RuleStart | undefined
    onPending: RulePending
  }
): ReactElement {
  const { screen, draft, refusals, onChange } = props
  const { item, name, refusal, choices, tab, onTab, onInsert } = props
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
    createElement(
      "div",
      { className: "simetra-settings__head" },
      createElement("h3", null, `${message("report.fieldOf")}: ${name}`),
      createElement(
        Button,
        { variant: "ghost", "data-action": "replace", onClick: onInsert },
        message("report.replaceMore")
      )
    ),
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
              ...{ screen, item, name },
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
