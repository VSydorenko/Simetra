import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"
import type { ResultCell } from "./types"

/** Слова клітинки без значення; `undefined` — текст дав хост. */
function wordsOf(cell: ResultCell): MessageKey | undefined {
  switch (cell.type) {
    case "text":
    case "ref":
      return undefined
    case "empty":
      return "value.empty"
    // Групи різні, а людині це одне: бачити їй не можна.
    case "hiddenRef":
    case "noAccess":
      return "value.noAccess"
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
