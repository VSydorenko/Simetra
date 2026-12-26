import { createElement, Fragment, useState, type ReactElement } from "react"
import type { DataWriter } from "simetra/data"
import {
  markDeletionAction,
  recordFlags,
  standardAttribute,
  type CatalogEntry,
} from "simetra/model"
import type { FormState, MessageKey, NewRecordWriter } from "simetra/ui/model"
import type { RowScope } from "../fields"
import { useTexts } from "../messages"
import { useOperationRight } from "../operation-right"
import { Menu } from "../primitives/menu"
import { QuestionDialog } from "./question-dialog"

/** The attribute that says the record is marked for deletion. */
export const markOf = (entry: CatalogEntry) =>
  standardAttribute(entry, markDeletionAction.transition!.column)

/** How both cards mark a saved row, for an object that has the mark. */
export function markingPorts(
  writer: Pick<DataWriter, "perform">,
  entry: CatalogEntry
): Pick<NewRecordWriter, "marking"> {
  const marked = markOf(entry)?.name
  if (marked === undefined) return {}
  const object = `${entry.kind}.${entry.name}`
  return {
    marking: {
      marked,
      ...(entry.operationFacts?.markDeletion === undefined
        ? {}
        : {
            set: (key, mark, base) =>
              writer.perform(
                object,
                "markDeletion",
                { key, ...base },
                { mark }
              ),
          }),
    },
  }
}

/**
 * What else the action does, in the words of the question; nothing — the action
 * goes without one. The server undoes the posting and the publication itself,
 * and removing the mark brings back neither.
 */
export function markReasons(
  entry: CatalogEntry,
  { marked, posted, shown }: Pick<FormState, "marked" | "posted" | "shown">
): readonly MessageKey[] {
  const { subordinates } = entry.operationFacts?.markDeletion ?? {}
  if (marked === true)
    return subordinates === true ? ["unmark.subordinates"] : []
  const published = recordFlags(entry).some(
    ({ flag, attribute }) =>
      flag === "published" && shown?.values[attribute.name] === true
  )
  return [
    ...(posted === true ? (["mark.posted"] as const) : []),
    ...(published ? (["mark.published"] as const) : []),
    ...(subordinates === true ? (["mark.subordinates"] as const) : []),
  ]
}

/**
 * The menu «…» of the card: «Mark for deletion» or «Remove the deletion mark».
 * A user without the right sees no menu; the mark of a posted document needs
 * the right to undo its posting too. The question stands outside the menu, so
 * the menu closes first and the focus comes back to its button.
 */
export function CardMenu(props: {
  entry: CatalogEntry
  draft: FormState
  rowScope: RowScope | null | undefined
  /** Runs the action of the frame. */
  onRun(this: void): void
}): ReactElement | null {
  const { entry, draft, rowScope, onRun } = props
  const mark = useOperationRight(entry, "markDeletion", rowScope?.value)
  const undo = useOperationRight(entry, "unpost", rowScope?.value)
  const { message } = useTexts()
  const [asking, setAsking] = useState<"mark" | "unmark">()
  const run = draft.marked === true ? draft.unmark : draft.mark
  const about = draft.marked === true ? "unmark" : "mark"
  const reasons = markReasons(entry, draft)
  // Запис змінив хтось інший: згоду на одну дію не можна віддати протилежній,
  // а без причин питати нема про що.
  if (
    asking !== undefined &&
    (asking !== about || run === undefined || reasons.length === 0)
  )
    setAsking(undefined)
  const rights = draft.posted === true ? [mark, undo] : [mark]
  if (draft.marked === undefined || rights.includes("denied")) return null
  return createElement(
    Fragment,
    null,
    createElement(Menu, {
      label: message("card.more"),
      busy:
        draft.state === "saving" &&
        (draft.action === "mark" || draft.action === "unmark"),
      items: [
        {
          id: about,
          label: message(
            draft.marked ? "action.unmarkDeletion" : "action.markDeletion"
          ),
          disabled: run === undefined || rights.includes("awaiting-snapshot"),
          onSelect: reasons.length === 0 ? onRun : () => setAsking(about),
        },
      ],
    }),
    asking !== undefined
      ? createElement(QuestionDialog, {
          about,
          text: reasons,
          onStay: () => setAsking(undefined),
          onLeave: () => {
            setAsking(undefined)
            onRun()
          },
        })
      : null
  )
}
