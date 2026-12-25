import { createElement, type CSSProperties, type ReactElement } from "react"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"
import { useNavigation } from "../navigation"
import type { ResultCell, ResultTarget } from "./types"

/** Слова клітинки без значення; `undefined` — текст дав хост. */
function wordsOf(cell: ResultCell): MessageKey | undefined {
  switch (cell.type) {
    case "text":
    case "ref":
      return undefined
    case "hiddenRef":
      return "value.hiddenRef"
    case "empty":
      return "value.empty"
    case "unknown":
      return "value.unknown"
    case "missing":
      return `value.missing.${cell.reason}`
  }
}

/** The text of a cell, one for the cell itself and for the name of its group. */
export function useCellText(): (cell: ResultCell) => string {
  const { message } = useTexts()
  return (cell) => {
    if (cell.type === "text") return cell.text
    if (cell.type === "ref") return cell.label
    return message(wordsOf(cell)!)
  }
}

/**
 * The room a button keeps from its start edge when it is scrolled into view:
 * the pinned columns before it.
 */
export const clearOfPinned = (pinned: number): CSSProperties => ({
  scrollMarginInlineStart: `calc(${pinned} * var(--spacing-result-group))`,
})

// Окремий компонент: адаптер навігації потрібен лише там, де є що відкрити.
function OpenButton(props: {
  target: ResultTarget
  text: string
  style: CSSProperties
}) {
  const { openCard } = useNavigation()
  const { object, key } = props.target
  return createElement(
    "button",
    {
      type: "button",
      className: "simetra-result__open",
      title: props.text,
      style: props.style,
      onClick: () => openCard(object, key),
    },
    props.text
  )
}

/**
 * The content of a cell. `pinned` — how many pinned columns stand before it:
 * a focused button must not stop under them. `plain` — the group of a parent
 * row, repeated for reading: it is not opened from here.
 */
export function CellContent(props: {
  cell: ResultCell
  pinned: number
  plain?: boolean
}): ReactElement {
  const { cell, pinned, plain = false } = props
  const text = useCellText()(cell)
  if (cell.type === "ref" && cell.target !== null && !plain)
    return createElement(OpenButton, {
      target: cell.target,
      text,
      style: clearOfPinned(pinned),
    })
  return createElement(
    "span",
    // Колонка стала, тож довге обрізається: повний текст дає підказка.
    {
      className: "simetra-result__text",
      "data-cell": cell.type,
      title: text,
    },
    text
  )
}
