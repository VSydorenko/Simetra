import { createElement, type ReactElement, type ReactNode } from "react"
import type { CatalogEntry } from "simetra/model"
import type { FormState } from "simetra/ui/model"
import { useCatalogIndex } from "../catalog"
import { RefView } from "../fields"
import { useTexts } from "../messages"
import { DELETION_MARK, MarkText, flagsOf } from "../record-flags"
import { markOf } from "./mark-deletion"
import { postingColumns } from "./posting"

/** The object in the singular: the declared name of one record, else its title. */
export function useSingularTitle(entry: CatalogEntry): string {
  return useSingularTitles()(entry)
}

/** {@link useSingularTitle} as a function, for many objects at once. */
export function useSingularTitles(): (entry: CatalogEntry) => string {
  const { title } = useTexts()
  const { presentationById } = useCatalogIndex()
  return (entry) => {
    const key = `catalog.${entry.kind}.${entry.name}`
    return title(
      `${key}.$singular`,
      presentationById.get(entry.id)?.singularTitle,
      title(key, entry.title, entry.name)
    )
  }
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
