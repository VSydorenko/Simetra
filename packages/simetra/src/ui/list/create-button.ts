import { FolderPlus, Plus } from "lucide-react"
import { createElement, useId, type ReactElement } from "react"
import type { CatalogEntry } from "simetra/model"
import { useTexts } from "../messages"
import { useOperationRightEach } from "../operation-right"
import { takesFolders } from "../folder"
import { useNavigation, type NewCardOptions } from "../navigation"
import { Button } from "../primitives/button"
import { useNewRecordScopes } from "../selected-scope"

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
  given: string | undefined,
  options: NewCardOptions = {}
): CreateOffer | undefined {
  return useCreateOffers([{ object, entry, scope: given, options }])[0]
}

/** {@link useCreateOffer} of every object, in their order. */
export function useCreateOffers(
  objects: readonly {
    readonly object: string
    readonly entry: CatalogEntry
    readonly scope?: string | undefined
    readonly options?: NewCardOptions
  }[]
): readonly (CreateOffer | undefined)[] {
  const { message, title } = useTexts()
  const navigation = useNavigation()
  const scopeOf = useNewRecordScopes()
  const asked = objects.map(({ object, entry, scope: given, options }) => {
    const { scope, missing } = scopeOf(entry, given)
    return { object, entry, scope: scope ?? null, missing, options }
  })
  const rights = useOperationRightEach("create", asked)
  return asked.map(({ object, entry, missing, options }, i) => {
    // Групу, якої створення не запише, база зберегла б елементом.
    if (options?.folder === true && !takesFolders(entry)) return undefined
    const create = navigation.newCard(object, options)
    if (create === undefined || entry.operationFacts?.create === undefined)
      return undefined
    // Без скоупу відповідь — «вирішить сервер», тож тут «ні» завжди про скоуп
    // рядка.
    if (rights[i] === "denied") return undefined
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
        : rights[i] === "awaiting-snapshot"
          ? { hint: "rights-reading", text: message("state.checkingRights") }
          : undefined
    return { create, reason }
  })
}

/**
 * «Create» of a list, and «Create folder» beside it where the object has
 * folders. Not offered without a route of a new record or without the right;
 * disabled with the reason while the scope of the record is not chosen. The
 * right is asked for the scope the record would get.
 */
export function CreateButton(props: {
  object: string
  entry: CatalogEntry
  /** The scope the record would get, over the selected one. */
  scope?: string | undefined
  /** The folder a new record goes into. */
  parent?: string | undefined
  /** What a press does instead of opening the route of a new record. */
  onCreate?: (() => void) | undefined
  /** With `onCreate`: it makes a folder. */
  folder?: boolean | undefined
}): ReactElement | null {
  const { object, entry, scope, parent, onCreate, folder = false } = props
  const { message } = useTexts()
  const reasonId = useId()
  // Власна дія робить одне: групу чи елемент.
  const kinds = onCreate === undefined ? [false, true] : [folder]
  const offers = useCreateOffers(
    kinds.map((folder) => ({
      object,
      entry,
      scope,
      options: { folder, parent },
    }))
  )
  const shown = kinds.flatMap((folder, i) => {
    const offer = offers[i]
    return offer === undefined ? [] : [{ folder, ...offer }]
  })
  // Право й скоуп у команд ті самі, тож і причина одна.
  const reason = shown[0]?.reason
  if (shown.length === 0) return null
  return createElement(
    "div",
    { className: "simetra-list__create" },
    shown.map(({ folder, create }, i) =>
      createElement(
        Button,
        {
          key: String(folder),
          ...(i === 0 ? { variant: "primary" as const } : {}),
          "data-action": folder ? "create-folder" : "create",
          disabled: reason !== undefined,
          // Вимкнена кнопка бере фокус, тож диктор каже й причину.
          "aria-describedby": reason && reasonId,
          onClick: onCreate ?? create,
        },
        createElement(folder ? FolderPlus : Plus, {
          size: "1em",
          "aria-hidden": true,
        }),
        message(folder ? "action.createFolder" : "action.create")
      )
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
