import { ArrowDown, ArrowUp, X } from "lucide-react"
import { createElement, useRef, type ReactElement, type ReactNode } from "react"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"
import { useRowFocus } from "../../primitives/row-focus"

export interface SettingRow {
  /** Tells the row from the others wherever it stands. */
  readonly key: string
  /** What the row is about: its buttons are named by it. */
  readonly title: ReactNode
  /** What stands instead of the title, such as a mark with a label. */
  readonly face?: ReactNode
  /** The place in depth, for a list of groups. */
  readonly level?: number
  readonly children?: ReactNode
  readonly onUp?: (() => void) | undefined
  readonly onDown?: (() => void) | undefined
  readonly onRemove?: (() => void) | undefined
}

/** An icon button of one row: a reader hears what it does and with what. */
export const RowButton = (props: {
  part: string
  words: string
  /** What the row is about. */
  of: ReactNode
  glyph: typeof X
  onClick: (() => void) | undefined
}): ReactElement =>
  createElement(
    Button,
    {
      ...{ variant: "ghost", "data-part": props.part, title: props.words },
      disabled: props.onClick === undefined,
      onClick: () => props.onClick?.(),
    },
    createElement(props.glyph, { size: "1em", "aria-hidden": true }),
    createElement(
      "span",
      { className: "simetra-hidden-text" },
      `${props.words}: `,
      props.of
    )
  )

/** Де стає фокус, коли зник останній рядок: перше поле того, що додає рядок. */
const REST = ":is(.simetra-settings__add, .simetra-settings__rule) button"

/**
 * A list a person arranges: every row has its own buttons. The focus stays on the
 * button of the row that moved, so a series of presses carries it on.
 */
export function SettingRows(props: {
  label: string
  rows: readonly SettingRow[]
  /** Said instead of an empty list. */
  empty?: string
  /** What adds a row; it takes the focus when the last row is gone. */
  children?: ReactNode
}): ReactElement {
  const { label, rows, empty, children } = props
  const { message } = useTexts()
  const list = useRef<HTMLDivElement>(null)
  const keepFocus = useRowFocus(list, "row", REST)
  const button = (
    row: SettingRow,
    part: string,
    words: string,
    glyph: typeof X,
    act: (() => void) | undefined
  ) =>
    createElement(RowButton, {
      ...{ part, words, glyph, of: row.title },
      onClick:
        act &&
        (() => {
          keepFocus(row.key, `[data-part="${part}"]`)
          act()
        }),
    })
  return createElement(
    "div",
    { ref: list },
    rows.length === 0
      ? empty === undefined
        ? null
        : createElement("p", { className: "simetra-settings__note" }, empty)
      : createElement(
          "ul",
          { className: "simetra-settings__rows", "aria-label": label },
          rows.map((row) =>
            createElement(
              "li",
              {
                ...{ key: row.key, "data-row": row.key },
                className: "simetra-settings__row",
                style: { "--settings-level": row.level ?? 0 } as object,
              },
              createElement(
                "span",
                { className: "simetra-settings__title" },
                row.face ?? row.title
              ),
              row.children,
              "onUp" in row
                ? button(row, "up", message("columns.up"), ArrowUp, row.onUp)
                : null,
              "onDown" in row
                ? button(
                    ...([row, "down", message("columns.down")] as const),
                    ...([ArrowDown, row.onDown] as const)
                  )
                : null,
              "onRemove" in row
                ? button(
                    ...([row, "remove", message("action.remove")] as const),
                    ...([X, row.onRemove] as const)
                  )
                : null
            )
          )
        ),
    children
  )
}
