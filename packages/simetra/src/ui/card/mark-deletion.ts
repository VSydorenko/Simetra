import {
  createElement,
  Fragment,
  useState,
  type ReactElement,
  type ReactNode,
} from "react"
import type { DataWriter } from "simetra/data"
import { useCan } from "simetra/data/react"
import {
  markDeletionAction,
  recordFlags,
  standardAttribute,
  type CatalogEntry,
} from "simetra/model"
import type { FormState, MessageKey, NewRecordWriter } from "simetra/ui/model"
import type { RowScope } from "../fields"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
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
 * «Mark for deletion» or «Remove the deletion mark»: one button, so the focus
 * stays on it after the action. A user without the right sees none; the mark of
 * a posted document needs the right to undo its posting too.
 */
export function MarkDeletion(props: {
  object: string
  entry: CatalogEntry
  draft: FormState
  rowScope: RowScope | null | undefined
  /** Runs the action of the frame. */
  onRun(this: void): void
}): ReactElement | null {
  const { object, entry, draft, rowScope, onRun } = props
  const options = rowScope ? { scope: rowScope.value } : {}
  // Право називає факт: у довідників прав це `administerRights`, а не дія.
  const { markDeletion, unpost } = entry.operationFacts ?? {}
  const mark = useCan(markDeletion?.right ?? "markDeletion", object, options)
  const undo = useCan(unpost?.right ?? "unpost", object, options)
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
  const button: ReactNode = createElement(
    Button,
    {
      variant: "ghost",
      busy:
        draft.state === "saving" &&
        (draft.action === "mark" || draft.action === "unmark"),
      disabled: run === undefined || rights.includes("awaiting-snapshot"),
      onClick: reasons.length === 0 ? onRun : () => setAsking(about),
    },
    message(draft.marked ? "action.unmarkDeletion" : "action.markDeletion")
  )
  return createElement(
    Fragment,
    null,
    button,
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
