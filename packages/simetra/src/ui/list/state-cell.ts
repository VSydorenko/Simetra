import { createElement, type ReactElement, type ReactNode } from "react"
import type { RowMutation, RowView } from "simetra/data/react"
import type { FormAction, MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"
import { stateTone, ToneGlyph } from "../primitives/notice"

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

type FailedMutation = Extract<RowMutation<"live">, { state: "failed" }>

/** A failed attempt, as the `RowMutation` of its row or the form that sent it tells it. */
export interface FailedAttempt {
  readonly action: FailedMutation["action"] | FormAction
  readonly carries: FailedMutation["carries"]
}

// Невдале проведення документ не змінило, але «Не збережено» про нього — неправда,
// коли зберігати було нічого. Одне правило для рядка списку й картки.
export const failedKey = ({
  action,
  carries,
}: FailedAttempt):
  "state.failed" | "state.failedSaveAndPost" | "state.failedPost" =>
  action !== "post"
    ? "state.failed"
    : carries
      ? "state.failedSaveAndPost"
      : "state.failedPost"

function StateText(props: { messageKey: MessageKey }) {
  return useTexts().message(props.messageKey)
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
  /** Of a `failed` row: what the attempt was, so that the cell names it. */
  failed?: FailedAttempt | undefined
  stale?: boolean
  /** `false`: the panel tells the reason of the state, so the cell is empty. */
  named?: boolean
  /** `aria-colindex` of the cell in a row that has not all the cells. */
  colIndex?: number
  /** The states of the record, for a narrow row: a wide one has columns. */
  marks?: ReactNode
}): ReactElement {
  const key =
    props.named === false
      ? undefined
      : props.state === "failed" && props.failed !== undefined
        ? failedKey(props.failed)
        : stateMessageKey(props.state)
  const tone = stateTone(props.state)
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
    props.marks ?? null,
    key === undefined
      ? null
      : createElement(
          "span",
          { className: "simetra-list__state-name", "data-tone": tone },
          // Відмову видно не лише кольором.
          createElement(ToneGlyph, {
            tone,
            className: "simetra-list__state-glyph",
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
