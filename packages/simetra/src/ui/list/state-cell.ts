import { createElement, type ReactElement } from "react"
import type { RowView } from "simetra/data/react"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"
import { STATE_CELL_WIDTH } from "./geometry"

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

/**
 * The first cell of a list row: the text name of the row state at a fixed
 * width. A state change is announced politely (`aria-live`); `errorCode` of a
 * failed save goes to `data-error` and `title` carries its text for a person.
 * `stale` (the `RowView.stale`
 * fact) adds the stale hint when a mutation state takes the label.
 */
export function StateCell(props: {
  state: DisplayState
  title?: string
  errorCode?: string
  stale?: boolean
}): ReactElement {
  const key = stateMessageKey(props.state)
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
      "aria-live": "polite",
      title: props.title,
      "data-error": props.errorCode,
      style: {
        flex: "none",
        width: STATE_CELL_WIDTH,
        overflow: "hidden",
      },
    },
    key === undefined ? null : createElement(StateText, { messageKey: key }),
    staleHint
      ? createElement(
          "span",
          { "data-hint": "stale" },
          createElement(StateText, { messageKey: "state.stale" })
        )
      : null
  )
}
