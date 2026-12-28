import { createElement, useId, useMemo, type ReactElement } from "react"
import { reportName, reportVariantSettings } from "simetra/model"
import type { ReportNode } from "simetra/ui/model"
import { useReportById } from "../catalog"
import { useTexts } from "../messages"
import { ReportMore } from "../report/report-more"
import { ReportNumbers } from "../report/report-numbers"
import {
  ReportBar,
  ReportBody,
  ReportFrame,
  ReportQuick,
} from "../report/report-quick"
import { useReportScreen } from "../report/use-report-screen"

/**
 * A report of the form with only the numbers of the record of the card. Rendered
 * on the open tab only: a closed one forms nothing.
 */
export function CardReport(props: {
  /** The logical name of the object of the card. */
  object: string
  node: ReportNode
  /** The key of the record. */
  id: string
  /** Nothing else stands on the tab, so its name is the title. */
  alone: boolean
}): ReactElement {
  const { object, node, id, alone } = props
  const { title, message } = useTexts()
  const entry = useReportById()(node.report)!
  const start = useMemo(() => {
    const variant = entry.variants.find((one) => one.id === node.variant)
    return {
      ...(variant === undefined
        ? {}
        : { initial: { settings: reportVariantSettings(variant) } }),
      fixed: [
        { where: { attribute: node.field, op: "eq" as const, value: id } },
      ],
    }
  }, [entry, node, id])
  const screen = useReportScreen({
    report: reportName(entry),
    // Запис і місце на формі: числа одного запису в картці іншого не стануть.
    instance: `card ${node.id} ${id}`,
    ...start,
    auto: true,
    fixedNote: message("report.fixed"),
  })
  const headingId = useId()
  return createElement(
    "div",
    { "data-related": node.id, className: "simetra-card__related" },
    createElement(
      ReportFrame,
      {
        screen,
        ...{ quick: "strip", part: true },
        "aria-labelledby": headingId,
      },
      createElement(ReportBar, {
        screen,
        heading: createElement(
          "h2",
          {
            id: headingId,
            className: alone ? "simetra-hidden-text" : "simetra-report__title",
          },
          node.title === undefined
            ? screen.name
            : title(`catalog.${object}.${node.id}`, node.title, "")
        ),
        children: createElement(ReportMore, { screen }),
      }),
      createElement(
        ReportBody,
        null,
        createElement(ReportQuick, { screen }),
        createElement(ReportNumbers, { screen })
      )
    )
  )
}
