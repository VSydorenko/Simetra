import { Plus } from "lucide-react"
import { createElement, useId, type ReactElement } from "react"
import type { CatalogEntry } from "simetra/model"
import { useTexts } from "../messages"
import { useOperationRight } from "../operation-right"
import { useNavigation } from "../navigation"
import { Button } from "../primitives/button"
import { useNewRecordScope } from "../selected-scope"

/** «Create» of an object as {@link useCreateOffer} allows it now. */
export interface CreateOffer {
  /** Opens the route of a new record. */
  readonly create: () => void
  /** Why it cannot be pressed yet; `undefined` — it can. */
  readonly reason: { readonly hint: string; readonly text: string } | undefined
}

/**
 * The one rule of «Create»: `undefined` — it is not offered. `given` — the
 * scope the record would get, over the selected one.
 */
export function useCreateOffer(
  object: string,
  entry: CatalogEntry,
  given: string | undefined
): CreateOffer | undefined {
  const { message, title } = useTexts()
  const create = useNavigation().newCard(object)
  const { scope, missing } = useNewRecordScope(entry, given)
  const can = useOperationRight(entry, "create", scope ?? null)
  if (create === undefined || entry.operationFacts?.create === undefined)
    return undefined
  // Без скоупу відповідь — «вирішить сервер», тож тут «ні» завжди про скоуп
  // рядка.
  if (can === "denied") return undefined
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
  return { create, reason }
}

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
  const { message } = useTexts()
  const reasonId = useId()
  const offer = useCreateOffer(object, entry, props.scope)
  if (offer === undefined) return null
  const { create, reason } = offer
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
