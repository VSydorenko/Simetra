import { ArrowDown, ArrowUp, X } from "lucide-react"
import {
  createElement,
  useLayoutEffect,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react"
import { useTexts } from "../../messages"
import { Button } from "../../primitives/button"

export interface SettingRow {
  readonly key: string
  /** The words of the row; the buttons are named by them. */
  readonly title: string
  /** What stands instead of the words, such as a mark with a label. */
  readonly face?: ReactNode
  /** The place in depth, for a list of groups. */
  readonly level?: number
  readonly children?: ReactNode
  readonly onUp?: (() => void) | undefined
  readonly onDown?: (() => void) | undefined
  readonly onRemove?: (() => void) | undefined
}

/**
 * A list a person arranges: every row has its own buttons. A button of a row that
 * moved keeps the focus, so a series of presses carries the row on.
 */
export function SettingRows(props: {
  label: string
  rows: readonly SettingRow[]
  /** Said instead of an empty list. */
  empty?: string
}): ReactElement {
  const { label, rows, empty } = props
  const { message } = useTexts()
  const list = useRef<HTMLUListElement>(null)
  // Рядок переїжджає разом із натиснутою кнопкою, і браузер забирає фокус.
  const pressed = useRef<{ key: string; part: string }>(undefined)
  useLayoutEffect(() => {
    const last = pressed.current
    if (last === undefined) return
    pressed.current = undefined
    ;[...(list.current?.querySelectorAll<HTMLElement>("[data-row]") ?? [])]
      .find((row) => row.dataset.row === last.key)
      ?.querySelector<HTMLElement>(`[data-part="${last.part}"]`)
      ?.focus()
  })
  const button = (
    row: SettingRow,
    part: string,
    words: string,
    glyph: typeof X,
    act: (() => void) | undefined
  ) =>
    createElement(
      Button,
      {
        ...{ variant: "ghost", "data-part": part, title: words },
        "aria-label": `${words}: ${row.title}`,
        disabled: act === undefined,
        onClick: () => {
          pressed.current = { key: row.key, part }
          act?.()
        },
      },
      createElement(glyph, { size: "1em", "aria-hidden": true })
    )
  if (rows.length === 0 && empty !== undefined)
    return createElement("p", { className: "simetra-settings__note" }, empty)
  return createElement(
    "ul",
    { ref: list, className: "simetra-settings__rows", "aria-label": label },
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
          ? button(row, "down", message("columns.down"), ArrowDown, row.onDown)
          : null,
        "onRemove" in row
          ? button(row, "remove", message("action.remove"), X, row.onRemove)
          : null
      )
    )
  )
}
