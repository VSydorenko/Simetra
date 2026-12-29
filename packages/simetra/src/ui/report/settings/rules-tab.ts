import {
  createElement,
  Fragment,
  useEffect,
  useState,
  type ReactElement,
} from "react"
import {
  REPORT_STYLES,
  reportCellAttribute,
  type CommandError,
  type Filter,
} from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useCatalogIndex } from "../../catalog"
import { HostFieldEditor, labelBy } from "../../fields"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { Field, type FieldControl } from "../../primitives/field"
import { FilterText } from "../filter-text"
import { filterAttribute } from "../record-names"
import { moved } from "../../primitives/row-focus"
import { setRule as ruled, type LookRule } from "./settings-draft"
import { SettingRows } from "./setting-rows"
import { NamedSelect, Note, useGroupTitles } from "./tab-parts"
import type { SettingsTabProps } from "./settings-tabs"

export const STYLE_WORDS = {
  red: "report.styleRed",
  green: "report.styleGreen",
  highlight: "report.styleHighlight",
} as const satisfies Record<LookRule["style"], MessageKey>

const OPS = {
  lt: "report.lt",
  lte: "report.lte",
  gt: "report.gt",
  gte: "report.gte",
  eq: "filter.eq",
  ne: "report.ne",
} as const satisfies Partial<Record<LookRule["when"]["op"], MessageKey>>
type Op = keyof typeof OPS
const OP_NAMES = Object.keys(OPS) as Op[]

/** The rule a person is making; the menu of a number gives its start. */
export interface RuleStart {
  readonly measure: string
  readonly value: string
  readonly style: LookRule["style"]
}

/** Tells the rule a person has made and not added; `undefined` — none. */
export type RulePending = (
  this: void,
  rule: LookRule | null | undefined
) => void

/** The rules that colour the numbers; the last one that holds wins. */
export function RulesTab(
  props: Pick<SettingsTabProps, "screen"> & {
    /** Of the whole report, of a table or of a field. */
    rules: readonly LookRule[]
    onRules(this: void, rules: readonly LookRule[]): void
    note: MessageKey
    /** The measures shown here: a new rule starts with the first of them. */
    measures: readonly string[]
    start?: RuleStart | undefined
    onPending: RulePending
  }
): ReactElement {
  const { screen, rules: format, onRules, start, onPending } = props
  const { entry, titleOf } = screen
  const { message } = useTexts()
  const catalog = useCatalogIndex()
  const groupTitle = useGroupTitles(screen)
  const [rule, setRule] = useState({
    measure:
      start?.measure ??
      // Варіант міг пережити свій показник, а правило його вже не візьме.
      props.measures.find((id) =>
        entry.measures.some((one) => one.id === id)
      ) ??
      entry.measures[0]!.id,
    op: "lt" as Op,
    value: (start?.value ?? "0") as unknown,
    style: start?.style ?? ("red" as LookRule["style"]),
  })
  const [error, setError] = useState<CommandError>()
  const fieldOf = (id: string) => {
    const measure = entry.measures.find((one) => one.id === id)
    return measure === undefined
      ? {
          title: groupTitle({ field: id }),
          attribute: filterAttribute({ report: entry, catalog }, id),
        }
      : { title: titleOf(measure), attribute: reportCellAttribute(id) }
  }
  const styles = REPORT_STYLES.map((value) => ({
    ...{ value, label: message(STYLE_WORDS[value]) },
  }))
  const styleOf = (value: string | null) =>
    REPORT_STYLES.find((one) => one === value)
  // Та сама умова може стояти двічі лише в оголошенні розробника.
  const keyOf = (at: number) => {
    const text = JSON.stringify(format[at]!.when)
    const before = format.slice(0, at)
    return `${text} ${before.filter(({ when }) => JSON.stringify(when) === text).length}`
  }
  const step = (at: number, by: -1 | 1) =>
    at + by < 0 || at + by >= format.length
      ? undefined
      : () => onRules(moved(format, at, by))
  const made: LookRule | undefined =
    error === undefined && typeof rule.value === "string" && rule.value !== ""
      ? {
          when: { attribute: rule.measure, op: rule.op, value: rule.value },
          style: rule.style,
        }
      : undefined
  // Набране, а не додане: «Сформувати» його не губить.
  const [isTouched, setTouched] = useState(start !== undefined)
  const touch = (part: Partial<typeof rule>) => {
    setTouched(true)
    setRule((now) => ({ ...now, ...part }))
  }
  const pending = !isTouched ? undefined : error === undefined ? made : null
  useEffect(() => onPending(pending), [JSON.stringify(pending)])
  const attribute = { ...reportCellAttribute(rule.measure), name: "bound" }
  return createElement(
    Fragment,
    null,
    createElement(Note, null, message(props.note)),
    createElement(
      SettingRows,
      {
        label: message("report.rules"),
        rows: format.map(({ when, style }, at) => {
          const words = createElement(FilterText, {
            ...{ filter: when as Filter, fieldOf },
          })
          return {
            ...{ key: keyOf(at), title: words },
            children: createElement(
              "span",
              { className: "simetra-settings__style", "data-style": style },
              createElement(NamedSelect, {
                label: createElement(
                  Fragment,
                  null,
                  `${message("report.style")}: `,
                  words
                ),
                ...{ options: styles, value: style },
                onChange: (next) => {
                  const found = styleOf(next)
                  if (found === undefined) return
                  onRules(
                    format.map((one, i) =>
                      i === at ? { when, style: found } : one
                    )
                  )
                },
              })
            ),
            ...{ onUp: step(at, -1), onDown: step(at, 1) },
            onRemove: () => onRules(format.filter((_, i) => i !== at)),
          }
        }),
      },
      createElement(
        "div",
        {
          ...{ role: "group", "aria-label": message("report.addRule") },
          className: "simetra-settings__rule",
        },
        createElement(NamedSelect, {
          label: message("report.measure"),
          options: entry.measures.map((one) => ({
            ...{ value: one.id, label: titleOf(one) },
          })),
          value: rule.measure,
          onChange: (measure) => measure !== null && touch({ measure }),
        }),
        createElement(NamedSelect, {
          label: message("filter.kind"),
          options: OP_NAMES.map((op) => ({
            ...{ value: op, label: message(OPS[op]) },
          })),
          value: rule.op,
          onChange: (next) => {
            const op = OP_NAMES.find((one) => one === next)
            if (op !== undefined) touch({ op })
          },
        }),
        createElement(Field, {
          label: message("report.bound"),
          labelBy: labelBy(attribute),
          children: (control: FieldControl) =>
            createElement(HostFieldEditor, {
              ...control,
              ...{ attribute, value: rule.value, rowScope: null },
              condition: true,
              onChange: (value, refused) => {
                setError(refused)
                touch({ value })
              },
            }),
        }),
        createElement(NamedSelect, {
          label: message("report.style"),
          ...{ options: styles, value: rule.style },
          onChange: (next) => {
            const style = styleOf(next)
            if (style !== undefined) touch({ style })
          },
        }),
        createElement(
          Button,
          {
            "data-action": "add-rule",
            disabled: made === undefined,
            onClick: () => {
              if (made === undefined) return
              setTouched(false)
              onRules(ruled(format, made, true))
            },
          },
          message("report.addRule")
        )
      )
    )
  )
}
