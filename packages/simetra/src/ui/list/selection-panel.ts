import { createElement, type ReactElement } from "react"
import type { UseRowsResult } from "simetra/data/react"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { HostStatus } from "../primitives/host-status"
import { PANEL_HEIGHT } from "./geometry"

/** What the panel reads from `useRows`. */
export type SelectionPanelView = Pick<
  UseRowsResult,
  | "status"
  | "error"
  | "reason"
  | "hasNewRows"
  | "needsRefresh"
  | "isStale"
  | "refresh"
  | "showNew"
>

/**
 * The selection panel over a list (P4-D spec §5.1): the read state of the host
 * in a slot of one height for every state, so the rows never move.
 */
export function SelectionPanel(props: {
  view: SelectionPanelView
  /** Number of rows whose change is not saved: `failed` and `conflict`. */
  problemRows: number
}): ReactElement {
  const { view, problemRows } = props
  const { message } = useTexts()
  return createElement(
    "div",
    {
      "data-region": "panel",
      className: "simetra-list__panel",
      // Довша за слот смуга прокручується, а не обрізається: дії лишаються
      // доступні за будь-якої ширини й без файлу стилів.
      style: { height: PANEL_HEIGHT, overflowY: "auto" },
    },
    createElement(HostStatus, {
      view,
      dataRefresh: view.needsRefresh
        ? { label: "action.refreshList", onClick: view.refresh }
        : undefined,
      // Лише число: назви рядків чи станів у регіоні змінювали б текст і тоді,
      // коли рядків з проблемою стільки ж, і диктор повторював би його.
      note:
        problemRows === 0
          ? null
          : createElement(
              "span",
              null,
              `${message("state.problemRows")}: ${problemRows}`
            ),
      actions: view.hasNewRows
        ? createElement(
            Button,
            { onClick: view.showNew },
            message("action.showNew")
          )
        : null,
    })
  )
}
