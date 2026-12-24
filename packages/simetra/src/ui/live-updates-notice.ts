import { createElement, type ReactElement } from "react"
import { useLiveUpdatesLost } from "simetra/data/react"
import { useTexts } from "./messages"
import { NoticeBand } from "./primitives/notice"

/**
 * The warning of an application shell that live updates are lost
 * (`useLiveUpdatesLost` of `simetra/data/react`), in the language of
 * `MessagesProvider`. Without the loss it shows nothing and takes no space;
 * it does not close and has no action.
 */
export function LiveUpdatesNotice(): ReactElement {
  const lost = useLiveUpdatesLost()
  const { message } = useTexts()
  return createElement(NoticeBand, {
    tone: lost ? "warning" : undefined,
    // Живий регіон стоїть у DOM завжди: скринрідер оголошує зміну вмісту
    // наявного регіону, а не щойно вставлений регіон.
    children: createElement(
      "div",
      { role: "status" },
      lost ? message("app.liveUpdatesLost") : null
    ),
  })
}
