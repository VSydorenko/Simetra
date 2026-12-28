import { FolderPlus, Plus, type LucideIcon } from "lucide-react"
import { createElement, useCallback, useId, type ReactElement } from "react"
import type { CanAnswer } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import type { MessageKey } from "simetra/ui/model"
import { useTexts } from "../messages"
import { useOperationRightEach } from "../operation-right"
import { takesFolders } from "../folder"
import { useNavigation, type NewCardOptions } from "../navigation"
import { Button } from "../primitives/button"
import { useNewRecordScopes, type NewRecordScope } from "../selected-scope"

/** Why a new record cannot be begun yet. */
export interface OfferReason {
  readonly hint: string
  readonly text: string
}

/**
 * The one reason of a «Create» that waits, for an object and a register alike:
 * the scope is not chosen, or the rights are being read; `undefined` — nothing
 * waits.
 */
export function useOfferReason(): (
  missing: NewRecordScope["missing"],
  right: CanAnswer | undefined
) => OfferReason | undefined {
  const { message, title } = useTexts()
  return useCallback(
    (missing, right) =>
      missing !== undefined
        ? {
            hint: "scope-missing",
            text: `${message("state.chooseScope")}: ${title(
              `catalog.${missing.kind}.${missing.name}`,
              missing.title,
              missing.name
            )}`,
          }
        : right === "awaiting-snapshot"
          ? { hint: "rights-reading", text: message("state.checkingRights") }
          : undefined,
    [message, title]
  )
}

/** «Create» of an object as {@link useCreateOffer} allows it now. */
export interface CreateOffer {
  /** Opens the route of a new record. */
  readonly create: () => void
  /** Why it cannot be pressed yet; `undefined` — it can. */
  readonly reason: OfferReason | undefined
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
  const reasonOf = useOfferReason()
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
    return { create, reason: reasonOf(missing, rights[i]) }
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
  if (shown.length === 0) return null
  return createElement(OfferButtons, {
    offers: shown.map(({ folder, create }) => ({
      action: folder ? "create-folder" : "create",
      icon: folder ? FolderPlus : Plus,
      label: folder
        ? ("action.createFolder" as const)
        : ("action.create" as const),
      onPress: onCreate ?? create,
    })),
    // Право й скоуп у команд ті самі, тож і причина одна.
    reason: shown[0]?.reason,
  })
}

/** The buttons that begin a new record, the first one primary, and why they wait. */
export function OfferButtons(props: {
  offers: readonly {
    readonly action: string
    readonly icon: LucideIcon
    readonly label: MessageKey
    onPress(this: void): void
  }[]
  reason: OfferReason | undefined
}): ReactElement {
  const { offers, reason } = props
  const { message } = useTexts()
  const reasonId = useId()
  return createElement(
    "div",
    { className: "simetra-list__create" },
    offers.map(({ action, icon, label, onPress }, i) =>
      createElement(
        Button,
        {
          key: action,
          ...(i === 0 ? { variant: "primary" as const } : {}),
          "data-action": action,
          disabled: reason !== undefined,
          // Вимкнена кнопка бере фокус, тож диктор каже й причину.
          "aria-describedby": reason && reasonId,
          onClick: onPress,
        },
        createElement(icon, { size: "1em", "aria-hidden": true }),
        message(label)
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
