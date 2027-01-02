import {
  createElement,
  Fragment,
  type ReactElement,
  type ReactNode,
} from "react"
import type { UseRowsResult } from "simetra/data/react"
import { LIMIT_REASONS } from "simetra/model"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { HostStatus } from "../primitives/host-status"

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
 * The read did not fit the time of the database because of the order or the
 * filter. The same read would not fit again: only a person repeats it.
 */
export const isTooWide = ({
  status,
  error,
}: Pick<UseRowsResult, "status" | "error">): boolean =>
  status === "error" &&
  error?.code === "command.timeout" &&
  error.reason === LIMIT_REASONS.narrowFilter

/**
 * The selection panel over a list (P4-D spec §5.1): the read state of the host
 * in a slot of one height for every state, so the rows never move. In a narrow
 * container there is no slot: a band or an action takes a row of its own.
 */
export function SelectionPanel(props: {
  view: SelectionPanelView
  /** Number of rows whose change is not saved: `failed` and `conflict`. */
  problemRows: number
  /** The rows are those of a searched text. */
  isSearched?: boolean
  /** Opens the conditions, when the read asks to narrow the filter. */
  onNarrow(this: void): void
  /** What the list says of the last action, with its state. */
  note?: ReactNode
}): ReactElement {
  const { view, problemRows, isSearched = false, note } = props
  const { message } = useTexts()
  return createElement(
    "div",
    {
      "data-region": "panel",
      className: "simetra-list__panel",
    },
    createElement(HostStatus, {
      view,
      // Повтор того самого пошуку скінчиться так само: допомагає відбір.
      readErrorText: isTooWide(view)
        ? "outcome.tooManyRows"
        : isSearched && view.error?.code === "command.timeout"
          ? "outcome.searchTooLong"
          : undefined,
      dataRefresh: view.needsRefresh
        ? { label: "action.refreshList", onClick: view.refresh }
        : undefined,
      // Лише число: назви рядків чи станів у регіоні змінювали б текст і тоді,
      // коли рядків з проблемою стільки ж, і диктор повторював би його.
      note: createElement(
        Fragment,
        null,
        problemRows === 0
          ? null
          : createElement(
              "span",
              null,
              `${message("state.problemRows")}: ${problemRows}`
            ),
        note
      ),
      actions: createElement(
        Fragment,
        null,
        isTooWide(view)
          ? createElement(
              Button,
              {
                "data-action": "narrow-filter",
                onClick: props.onNarrow,
              },
              message("action.narrowFilter")
            )
          : null,
        view.hasNewRows
          ? createElement(
              Button,
              { onClick: view.showNew },
              message("action.showNew")
            )
          : null
      ),
    })
  )
}
