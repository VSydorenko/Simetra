import { createElement, Fragment, useState, type ReactElement } from "react"
import { useCan } from "simetra/data/react"
import { reportName } from "simetra/model"
import { useTexts } from "../messages"
import { MenuButton, MenuList, useMenuHandle } from "../primitives/menu"
import { SettingsWindow } from "./settings/settings-window"
import type { ReportScreen } from "./use-report-screen"

/** «…» of a report: its settings, and one more page of it where there are pages. */
export function ReportMore(props: {
  screen: ReportScreen
  /** Offers «Open once more». */
  onOpenAgain?: (this: void) => void
}): ReactElement | null {
  const { screen, onOpenAgain } = props
  const { message } = useTexts()
  const handle = useMenuHandle()
  const [isOpen, setOpen] = useState(false)
  // Формувати не можна — то й налаштовувати нічого.
  const right = useCan("use", reportName(screen.entry))
  if (right === "denied" || right === "awaiting-snapshot") return null
  return createElement(
    Fragment,
    null,
    createElement(MenuList, {
      handle,
      itemsOf: () => [
        {
          id: "settings",
          label: message("report.settings"),
          onSelect: () => setOpen(true),
        },
        ...(onOpenAgain === undefined
          ? []
          : [
              {
                id: "openAgain",
                label: message("report.openAgain"),
                onSelect: onOpenAgain,
              },
            ]),
      ],
      button: createElement(MenuButton, {
        ...{ of: "report", label: message("report.more") },
      }),
    }),
    isOpen
      ? createElement(SettingsWindow, {
          ...{ screen, onClose: () => setOpen(false) },
        })
      : null
  )
}
