import { createElement, type ReactElement } from "react"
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

/** The text of a cell, one for every table of cells. */
export function useCellText(): (cell: ResultCell) => string {
  const { message } = useTexts()
  return (cell) => {
    if (cell.type === "text") return cell.text
    if (cell.type === "ref") return cell.label
    return message(wordsOf(cell)!)
  }
}

// Окремий компонент: адаптер навігації потрібен лише там, де є що відкрити.
function OpenButton(props: { target: ResultTarget; text: string }) {
  const { openCard } = useNavigation()
  const { object, key } = props.target
  return createElement(
    "button",
    {
      type: "button",
      className: "simetra-result__open",
      title: props.text,
      onClick: () => openCard(object, key),
    },
    props.text
  )
}

/** The content of a cell. */
export function CellContent({ cell }: { cell: ResultCell }): ReactElement {
  const text = useCellText()(cell)
  if (cell.type === "ref" && cell.target !== null)
    return createElement(OpenButton, { target: cell.target, text })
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
