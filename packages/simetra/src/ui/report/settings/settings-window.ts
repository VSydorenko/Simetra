import { createElement, useState, type ReactElement } from "react"
import { reportLookOf } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { Dialog } from "../../primitives/dialog"
import { Tabs } from "../../primitives/tabs"
import type { ReportScreen } from "../use-report-screen"
import type { SettingsDraft } from "./settings-draft"
import {
  LookTab,
  MeasuresTab,
  OrderTab,
  StructureTab,
  type SettingsTabProps,
} from "./settings-tabs"

const TABS: readonly (readonly [
  id: string,
  title: MessageKey,
  tab: (props: SettingsTabProps) => ReactElement,
])[] = [
  ["structure", "report.structure", StructureTab],
  ["measures", "report.measures", MeasuresTab],
  ["order", "report.order", OrderTab],
  ["look", "report.look", LookTab],
]

/**
 * All the settings of a report. It edits a copy: the report takes it with «Form»,
 * and any other way out changes nothing.
 */
export function SettingsWindow(props: {
  screen: ReportScreen
  onClose(this: void): void
}): ReactElement {
  const { screen, onClose } = props
  const { choice, variant, name, apply } = screen
  const { message } = useTexts()
  const [draft, setDraft] = useState<SettingsDraft>(() => ({
    settings: choice.settings,
    off: choice.off ?? [],
    look: reportLookOf(variant, choice.look),
  }))
  const [tab, setTab] = useState(TABS[0]![0])
  const label = `${message("report.settingsTitle")}: ${name}`
  // Без показника звіту немає чого рахувати.
  const isReady = draft.settings.measures.length > 0
  return createElement(
    Dialog,
    { label, onClose },
    createElement(
      "div",
      { className: "simetra-settings", "data-region": "report-settings" },
      createElement("h2", { className: "simetra-settings__name" }, label),
      createElement(Tabs, {
        label: message("report.settingsTitle"),
        value: tab,
        onChange: setTab,
        items: TABS.map(([id, title, Content]) => ({
          ...{ id, title: message(title), whileOpen: true },
          mark:
            id === "measures" && !isReady
              ? message("report.noMeasures")
              : undefined,
          content: createElement(Content, {
            ...{ screen, draft, onChange: setDraft },
          }),
        })),
      }),
      createElement(
        "footer",
        { className: "simetra-settings__actions" },
        createElement(
          "span",
          { role: "status", className: "simetra-field__error" },
          isReady ? null : message("report.noMeasures")
        ),
        createElement(Button, { onClick: onClose }, message("action.cancel")),
        createElement(
          Button,
          {
            ...{ variant: "primary", "data-action": "apply" },
            onClick: () => {
              if (!isReady) return setTab("measures")
              onClose()
              apply(draft)
            },
          },
          message("report.form")
        )
      )
    )
  )
}
