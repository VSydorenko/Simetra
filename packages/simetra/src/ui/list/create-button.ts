import { Plus } from "lucide-react"
import { createElement, useId, type ReactElement } from "react"
import type { CatalogEntry } from "simetra/model"
import { useTexts } from "../messages"
import { useOperationRight } from "../operation-right"
import { useNavigation } from "../navigation"
import { Button } from "../primitives/button"
import { useNewRecordScope } from "../selected-scope"

/**
 * «Create» of a list. Not offered without a route of a new record or without
 * the right; disabled with the reason while the scope of the record is not
 * chosen. The right is asked for the scope the record would get.
 */
export function CreateButton(props: {
  object: string
  entry: CatalogEntry
  /** The scope the record would get, over the selected one. */
  scope?: string | undefined
  /** What a press does instead of opening the route of a new record. */
  onCreate?: (() => void) | undefined
}): ReactElement | null {
  const { object, entry, onCreate } = props
  const { message, title } = useTexts()
  const reasonId = useId()
  const create = useNavigation().newCard(object)
  const { scope, missing } = useNewRecordScope(entry, props.scope)
  const can = useOperationRight(entry, "create", scope ?? null)
  if (create === undefined || entry.operationFacts?.create === undefined)
    return null
  // Без скоупу відповідь — «вирішить сервер», тож тут «ні» завжди про скоуп
  // рядка.
  if (can === "denied") return null
  const reason =
    missing !== undefined
      ? {
          hint: "scope-missing",
          text: `${message("state.chooseScope")}: ${title(
            `catalog.${missing.kind}.${missing.name}`,
            missing.title,
            missing.name
          )}`,
        }
      : can === "awaiting-snapshot"
        ? { hint: "rights-reading", text: message("state.checkingRights") }
        : undefined
  return createElement(
    "div",
    { className: "simetra-list__create" },
    createElement(
      Button,
      {
        variant: "primary",
        "data-action": "create",
        disabled: reason !== undefined,
        // Вимкнена кнопка бере фокус, тож диктор каже й причину.
        "aria-describedby": reason && reasonId,
        onClick: onCreate ?? create,
      },
      createElement(Plus, { size: "1em", "aria-hidden": true }),
      message("action.create")
    ),
    reason === undefined
      ? null
      : createElement(
          "span",
          {
            id: reasonId,
            "data-hint": reason.hint,
            className: "simetra-list__create-reason",
          },
          reason.text
        )
  )
}
