import { createElement, useEffect, useId, type ReactElement } from "react"
import type { ReportChoice } from "simetra/data/react"
import { PageTitle } from "../catalog"
import { ReportMore } from "./report-more"
import { ReportNumbers } from "./report-numbers"
import { ReportBar, ReportBody, ReportFrame, ReportQuick } from "./report-quick"
import { useReportScreen, type ReportScreenOptions } from "./use-report-screen"

export interface ReportHostProps extends ReportScreenOptions {
  /** The host is the page: it names the browser tab too (`PageTitle`). */
  page?: boolean
  /** What is chosen on the screen, at once and after every change. */
  onChoice?(choice: ReportChoice): void
  /** Offers «Open once more»: it gets what is chosen on the screen. */
  onOpenAgain?(choice: ReportChoice): void
}

/**
 * The screen of a report: the variants of the developer and of the person, the period, the filters
 * the developer brought to the screen and the sheet with the numbers. Only a
 * press of «Form» and a choice of a variant form the report; a changed period or
 * filter leaves the numbers under a band that says so.
 * Needs `CatalogProvider`, `DataRuntimeProvider`, `NavigationProvider`, and a
 * column of a known height around it: the sheet scrolls inside.
 */
export function ReportHost(props: ReportHostProps): ReactElement {
  const { page, onChoice, onOpenAgain, ...options } = props
  const screen = useReportScreen(options)
  const { name, choice } = screen
  const isKnown = screen.isReady
  useEffect(() => {
    if (isKnown) onChoice?.(choice)
  }, [isKnown, onChoice, choice])
  const headingId = useId()
  return createElement(
    ReportFrame,
    { screen, "aria-labelledby": headingId },
    page ? createElement(PageTitle, null, name) : null,
    createElement(
      ReportBar,
      {
        screen,
        heading: createElement(
          "h1",
          { id: headingId, className: "simetra-report__title" },
          name
        ),
      },
      createElement(ReportMore, {
        screen,
        ...(onOpenAgain === undefined
          ? {}
          : { onOpenAgain: () => onOpenAgain(choice) }),
      })
    ),
    createElement(
      ReportBody,
      null,
      createElement(ReportQuick, { screen }),
      createElement(ReportNumbers, { screen })
    )
  )
}
