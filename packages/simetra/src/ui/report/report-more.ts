import { createElement, type ReactElement } from "react"
import { useCan } from "simetra/data/react"
import { reportName } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"
import { MenuButton, MenuList, useMenuHandle } from "../primitives/menu"
import type { ReportScreen } from "./use-report-screen"

/**
 * «…» of a report: its settings, the saved variants of the person, and one more
 * page of it where there are pages.
 */
export function ReportMore(props: {
  screen: ReportScreen
  /** Offers «Open once more». */
  onOpenAgain?: (this: void) => void
}): ReactElement | null {
  const { screen, onOpenAgain } = props
  const { message } = useTexts()
  const handle = useMenuHandle()
  const { own } = screen
  // Формувати не можна — то й налаштовувати нічого.
  const right = useCan("use", reportName(screen.entry))
  if (right === "denied" || right === "awaiting-snapshot") return null
  const act = (
    id: string,
    words: MessageKey,
    onSelect: (this: void) => void
  ) => ({
    ...{ id, label: message(words), onSelect },
  })
  return createElement(MenuList, {
    handle,
    itemsOf: () => [
      {
        id: "settings",
        label: message("report.settings"),
        onSelect: () => screen.settings.open(),
      },
      ...(own.canCreate
        ? [act("saveAs", "report.saveAsMore", () => own.ask("create"))]
        : []),
      ...(own.current === undefined || !own.canCreate
        ? []
        : [
            ...(own.isUnsaved
              ? [act("save", "action.save", () => own.save())]
              : []),
            act("rename", "report.renameOwnMore", () => own.ask("rename")),
            ...(own.isDefault === undefined
              ? []
              : [
                  act(
                    "default",
                    own.isDefault ? "report.clearDefault" : "report.setDefault",
                    own.toggleDefault
                  ),
                ]),
            act("remove", "report.removeOwnMore", () => own.ask("remove")),
          ]),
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
  })
}
