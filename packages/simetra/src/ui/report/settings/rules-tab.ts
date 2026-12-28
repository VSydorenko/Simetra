import { createElement, Fragment, useState, type ReactElement } from "react"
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
import { setRules, withRule, type LookRule } from "./settings-draft"
import { moved } from "./settings-draft"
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

/** The rules that colour the numbers; the last one that holds wins. */
export function RulesTab(
  props: SettingsTabProps & { start?: RuleStart | undefined }
): ReactElement {
  const { screen, draft, onChange, start } = props
  const { entry, titleOf } = screen
  const { message } = useTexts()
  const catalog = useCatalogIndex()
  const groupTitle = useGroupTitles(screen)
  const { format } = draft.look
  const [rule, setRule] = useState({
    measure:
      start?.measure ?? draft.settings.measures[0] ?? entry.measures[0]!.id,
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
  const step = (at: number, by: -1 | 1) =>
    at + by < 0 || at + by >= format.length
      ? undefined
      : () => onChange(setRules(draft, moved(format, at, by)))
  const isReady =
    error === undefined && typeof rule.value === "string" && rule.value !== ""
  const attribute = { ...reportCellAttribute(rule.measure), name: "bound" }
  return createElement(
    Fragment,
    null,
    createElement(Note, null, message("report.rulesNote")),
    createElement(SettingRows, {
      label: message("report.rules"),
      rows: format.map(({ when, style }, at) => {
        const { title } = fieldOf(when.attribute)
        return {
          ...{ key: `${at} ${JSON.stringify(when)}`, title },
          face: createElement(FilterText, { filter: when as Filter, fieldOf }),
          children: createElement(
            "span",
            { className: "simetra-settings__style", "data-style": style },
            createElement(NamedSelect, {
              label: `${message("report.style")}: ${title}`,
              ...{ options: styles, value: style },
              onChange: (next) => {
                const found = styleOf(next)
                if (found === undefined) return
                onChange(
                  setRules(
                    draft,
                    format.map((one, i) =>
                      i === at ? { when, style: found } : one
                    )
                  )
                )
              },
            })
          ),
          ...{ onUp: step(at, -1), onDown: step(at, 1) },
          onRemove: () =>
            onChange(
              setRules(
                draft,
                format.filter((_, i) => i !== at)
              )
            ),
        }
      }),
    }),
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
        onChange: (measure) =>
          measure !== null && setRule((now) => ({ ...now, measure })),
      }),
      createElement(NamedSelect, {
        label: message("filter.kind"),
        options: OP_NAMES.map((op) => ({
          ...{ value: op, label: message(OPS[op]) },
        })),
        value: rule.op,
        onChange: (next) => {
          const op = OP_NAMES.find((one) => one === next)
          if (op !== undefined) setRule((now) => ({ ...now, op }))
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
              setRule((now) => ({ ...now, value }))
            },
          }),
      }),
      createElement(NamedSelect, {
        label: message("report.style"),
        ...{ options: styles, value: rule.style },
        onChange: (next) => {
          const style = styleOf(next)
          if (style !== undefined) setRule((now) => ({ ...now, style }))
        },
      }),
      createElement(
        Button,
        {
          "data-action": "add-rule",
          disabled: !isReady,
          onClick: () => {
            const { measure, op, value, style } = rule
            const when = { attribute: measure, op, value: value as string }
            // Те саме правило вдруге тут не знімає: для цього є хрестик.
            if (format.some((one) => sameRule(one, { when, style }))) return
            onChange(setRules(draft, withRule(format, { when, style })))
          },
        },
        message("report.addRule")
      )
    )
  )
}

const sameRule = (a: LookRule, b: LookRule) =>
  JSON.stringify([a.when, a.style]) === JSON.stringify([b.when, b.style])
