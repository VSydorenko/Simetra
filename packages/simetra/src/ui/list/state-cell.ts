import { CircleAlert, TriangleAlert } from "lucide-react"
import { createElement, type ReactElement } from "react"
import type { RowView } from "simetra/data/react"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"

/** The state a host shows for a row: `RowView.state`, priority applied by the core. */
export type DisplayState = RowView["state"]

const STATE_KEYS: Record<DisplayState, MessageKey | undefined> = {
  synced: undefined,
  pending: "state.pending",
  unknown: "state.unknown",
  failed: "state.failed",
  conflict: "state.conflict",
  stale: "state.stale",
  hidden: "state.hidden",
  removed: "state.removed",
}

/** The message key of a display state; `synced` has none. */
export function stateMessageKey(state: DisplayState): MessageKey | undefined {
  return STATE_KEYS[state]
}

function StateText(props: { messageKey: MessageKey }) {
  return useTexts().message(props.messageKey)
}

/**
 * The label of an incompatible client (`isStale` of a hook): the card and the
 * list panel show it alike.
 */
export function UpdateRequiredLabel(): ReactElement {
  return createElement(
    "span",
    { "data-app": "update-required" },
    useTexts().message("app.updateRequired")
  )
}

// Відмову видно не лише кольором: поруч із назвою стану стоїть гліф, той
// самий, що у смуги повідомлення.
const GLYPHS: Partial<Record<DisplayState, typeof CircleAlert>> = {
  failed: CircleAlert,
  conflict: TriangleAlert,
}

/**
 * The last cell of a list row: the text name of the row state at a reserved
 * width. It is not a live region: the host status tells the number of rows with
 * a problem. `errorCode` of a failed save goes to `data-error`; the card, which
 * the row opens, tells the reason. `stale` (the `RowView.stale` fact) adds the
 * stale hint when a mutation state takes the label.
 */
export function StateCell(props: {
  state: DisplayState
  errorCode?: string
  stale?: boolean
  /** `aria-colindex` of the cell in a row that has not all the cells. */
  colIndex?: number
}): ReactElement {
  const key = stateMessageKey(props.state)
  const Glyph = GLYPHS[props.state]
  // Стан мутації старший за `stale` у назві (`docs/architecture/page-hosts.md` «Стан → показ → дії»), але факт
  // застарілості не зникає: підказка стоїть поруч. `hidden` і `removed`
  // значень не мають, тож і застарілості показувати нема чого.
  const staleHint =
    props.stale === true &&
    props.state !== "stale" &&
    props.state !== "hidden" &&
    props.state !== "removed"
  return createElement(
    "span",
    {
      role: "gridcell",
      "aria-colindex": props.colIndex,
      className: "simetra-list__state",
      "data-error": props.errorCode,
    },
    key === undefined
      ? null
      : createElement(
          "span",
          { className: "simetra-list__state-name" },
          Glyph === undefined
            ? null
            : createElement(Glyph, {
                className: "simetra-list__state-glyph",
                size: "1em",
                "aria-hidden": true,
              }),
          createElement(StateText, { messageKey: key })
        ),
    staleHint
      ? createElement(
          "span",
          { "data-hint": "stale" },
          createElement(StateText, { messageKey: "state.stale" })
        )
      : null
  )
}
