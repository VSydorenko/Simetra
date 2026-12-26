import { createElement } from "react"
import type { CatalogEntrySection } from "simetra/model"
import type {
  Line,
  LinesComparison,
  LinesSide,
  MessageKey,
} from "simetra/ui/model"
import { useTexts } from "../messages"

/** How a line differs from the other side: a word beside the line, not only a colour. */
export interface LineMark {
  readonly word: MessageKey
  /** The attributes that differ, when both sides have the line. */
  readonly fields: ReadonlySet<string>
}

const NO_FIELDS: ReadonlySet<string> = new Set()

/** The marks of both tables by the line key. */
export function lineMarks(
  { keyName }: CatalogEntrySection,
  { changed, enteredOnly, serverOnly }: LinesComparison
): Readonly<Record<LinesSide, ReadonlyMap<string, LineMark>>> {
  const keyOf = (line: Line) => String(line[keyName])
  const only = (lines: readonly Line[], word: MessageKey) =>
    lines.map((line): [string, LineMark] => [
      keyOf(line),
      { word, fields: NO_FIELDS },
    ])
  const both = (side: "entered" | "server") =>
    changed.map((change): [string, LineMark] => [
      keyOf(change[side]),
      {
        word: "lines.changed",
        fields: new Set(change.fields.map(({ name }) => name)),
      },
    ])
  return {
    mine: new Map([...both("entered"), ...only(enteredOnly, "lines.onlyMine")]),
    server: new Map([
      ...both("server"),
      ...only(serverOnly, "lines.onlyServer"),
    ]),
  }
}

/** The word of a mark, in the row header: the row is named with it. */
export function MarkText({ mark }: { mark: LineMark | undefined }) {
  const { message } = useTexts()
  return mark === undefined
    ? null
    : createElement(
        "span",
        { "data-mark": mark.word, className: "simetra-card__line-mark" },
        ` ${message(mark.word)}`
      )
}
