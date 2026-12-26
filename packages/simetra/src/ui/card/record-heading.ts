import { createElement, type ReactElement, type ReactNode } from "react"
import { standardAttribute, type CatalogEntry } from "simetra/model"
import {
  valueText,
  zonedTimeOf,
  type FormState,
  type ShownRow,
} from "simetra/ui/model"
import { useCatalogIndex, useTimeZone } from "../catalog"
import { RefView, refPresentation } from "../fields"
import { useTextOptions, useTexts } from "../messages"
import { DELETION_MARK, MarkText, flagsOf } from "../record-flags"
import { markOf } from "./mark-deletion"
import { postingColumns } from "./posting"

/** The object in the singular: the declared name of one record, else its title. */
export function useSingularTitle(entry: CatalogEntry): string {
  const { title } = useTexts()
  const { presentationById } = useCatalogIndex()
  const key = `catalog.${entry.kind}.${entry.name}`
  return title(
    `${key}.$singular`,
    presentationById.get(entry.id)?.singularTitle,
    title(key, entry.title, entry.name)
  )
}

/**
 * The name of a record on its card: «№ 000123 від 21.12.2026» for a kind with a
 * number and a date, else the presentation of the row. `undefined` — the row is
 * not shown: its key would say nothing.
 */
export function useRecordName(
  entry: CatalogEntry,
  shown: ShownRow | undefined
): string | undefined {
  const { message } = useTexts()
  const options = useTextOptions()
  const timezone = useTimeZone()
  if (shown === undefined) return undefined
  const number = standardAttribute(entry, "number")
  const date = standardAttribute(entry, "date")
  if (
    number !== undefined &&
    date !== undefined &&
    // Застосунок назвав записи інакше: його назва старша.
    entry.presentation?.attribute === number.name
  ) {
    const own = shown.values[number.name]
    const moment = shown.values[date.name]
    // Час у назві зайвий: у полі він є.
    const day =
      zonedTimeOf(moment, timezone)?.local.split("T")[0] ?? moment ?? undefined
    // Непрочитаного номера «Без номера» не називаємо.
    if (own !== undefined && day !== undefined) {
      const text = valueText({ ...date, type: "Date" }, day, {
        ...options,
        timezone,
      })
      const digits =
        own === null || own === ""
          ? message("card.noNumber")
          : `${message("card.number")} ${String(own as string | number | bigint)}`
      return text.type === "text"
        ? `${digits} ${message("card.dated")} ${text.text}`
        : digits
    }
  }
  const presentation = refPresentation(shown, entry)
  // Ключ людині нічого не каже: запис без представлення — «Без назви».
  return presentation === shown.key ? message("card.unnamed") : presentation
}

/**
 * The states of the saved record, a dot and a word each, as in the list:
 * marked for deletion, posted or not, published, an invalid user.
 */
export function RecordMarks(props: {
  entry: CatalogEntry
  draft: FormState
  /** The movements tab says when the document was posted. */
  momentElsewhere: boolean
}): ReactElement {
  const { entry, draft, momentElsewhere } = props
  const values = draft.shown?.values
  const mark = markOf(entry)
  const { posted, at } = postingColumns(entry)
  const moment = at && values?.[at.name]
  // Живий регіон: стан міняє дія, а фокус лишається на її кнопці.
  return createElement(
    "div",
    { className: "simetra-card__marks", "aria-live": "polite" },
    mark !== undefined && values?.[mark.name] === true
      ? createElement(
          "span",
          { "data-hint": "deletion-marked" },
          createElement(MarkText, DELETION_MARK)
        )
      : null,
    flagsOf(entry).map((flag) => {
      const on = values?.[flag.name]
      const look = on === true ? flag : on === false ? flag.without : undefined
      if (look === undefined) return null
      const isPosted = flag.name === posted && on === true
      return createElement(
        "span",
        {
          key: flag.name,
          "data-flag": flag.name,
          "data-hint": isPosted ? "posted" : undefined,
        },
        createElement(MarkText, { word: look.word, tone: look.tone }),
        isPosted &&
          !momentElsewhere &&
          at !== undefined &&
          moment !== undefined &&
          moment !== null
          ? [
              " ",
              createElement(RefView, {
                key: "at",
                attribute: at,
                value: moment,
              }),
            ]
          : null
      )
    })
  )
}

/** What the record is, its states and the actions a person needs rarely. */
export function RecordHeading(props: {
  id: string
  /** The name of the object, over the name of the record. */
  over: string
  name: string | undefined
  marks: ReactNode
  menu: ReactNode
}): ReactElement {
  const { id, over, name, marks, menu } = props
  return createElement(
    "div",
    { className: "simetra-card__head" },
    createElement(
      "div",
      { className: "simetra-card__title" },
      createElement(
        "h1",
        { id, className: "simetra-card__heading" },
        createElement("span", { className: "simetra-card__object" }, over),
        " ",
        createElement("span", { className: "simetra-card__name" }, name)
      ),
      marks
    ),
    menu
  )
}
