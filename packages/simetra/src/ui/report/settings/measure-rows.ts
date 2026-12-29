import { createElement, useId, type ReactElement } from "react"
import { useTexts } from "../../messages"
import { moved } from "../../primitives/row-focus"
import type { ReportScreen } from "../use-report-screen"
import { SettingRows } from "./setting-rows"

/** Measures to choose from: the shown ones first, in their order. */
export function MeasureRows(props: {
  screen: Pick<ReportScreen, "entry" | "titleOf">
  label: string
  shown: readonly string[]
  onChange(this: void, shown: readonly string[]): void
}): ReactElement {
  const { screen, label, shown, onChange } = props
  const { entry, titleOf } = screen
  const id = useId()
  const { message } = useTexts()
  const all = [
    ...shown,
    ...entry.measures.flatMap((one) => (shown.includes(one.id) ? [] : one.id)),
  ]
  const step = (at: number, by: -1 | 1) =>
    at >= shown.length || at + by < 0 || at + by >= shown.length
      ? undefined
      : () => onChange(moved(shown, at, by))
  return createElement(SettingRows, {
    label,
    rows: all.map((measure, at) => {
      const found = entry.measures.find((one) => one.id === measure)
      // Варіант пережив свій показник: його видно словами, і його можна зняти.
      const title =
        found === undefined ? message("report.goneAccess") : titleOf(found)
      const isOn = at < shown.length
      return {
        ...{ key: measure, title },
        face: createElement(
          "label",
          { className: "simetra-settings__check" },
          createElement("input", {
            ...{ type: "checkbox", id: `${id}-${measure}`, checked: isOn },
            onChange: () =>
              onChange(
                isOn
                  ? shown.filter((one) => one !== measure)
                  : [...shown, measure]
              ),
          }),
          title
        ),
        ...{ onUp: step(at, -1), onDown: step(at, 1) },
      }
    }),
  })
}
