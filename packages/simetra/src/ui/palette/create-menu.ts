import { ChevronDown, Plus, type LucideIcon } from "lucide-react"
import { createElement, Fragment, type ReactElement } from "react"
import type { CatalogEntry } from "simetra/model"
import { useSingularTitles } from "../card/record-heading"
import { useCatalogIndex } from "../catalog"
import { useCreateOffers } from "../list/create-button"
import { useTexts } from "../messages"
import { Menu } from "../primitives/menu"

/** An object of the application a surface over all of them offers. */
export interface OfferedObject {
  /** The logical name, `"<Kind>.<Name>"`. */
  readonly object: string
  readonly icon?: LucideIcon | undefined
}

/** A new record of one object, as the rule of «Create» allows it now. */
export interface OfferedCreate {
  readonly object: string
  /** One record of the object. */
  readonly title: string
  readonly icon: LucideIcon | undefined
  /** Why it cannot be pressed yet. */
  readonly reason: string | undefined
  readonly create: () => void
}

/** The objects a new record may be created of, one rule with «Create» of a list. */
export function useOfferedCreates(
  objects: readonly OfferedObject[]
): readonly OfferedCreate[] {
  const { byRef } = useCatalogIndex()
  const singular = useSingularTitles()
  const known = objects.flatMap(({ object, icon }) => {
    const entry: CatalogEntry | undefined = byRef.get(object)
    return entry === undefined ? [] : [{ object, icon, entry }]
  })
  const offers = useCreateOffers(known)
  return known.flatMap(({ object, icon, entry }, i) => {
    const offer = offers[i]
    return offer === undefined
      ? []
      : [
          {
            object,
            title: singular(entry),
            icon,
            reason: offer.reason?.text,
            create: offer.create,
          },
        ]
  })
}

export interface CreateMenuProps {
  /** In the order of the menu; one that may not be created is left out. */
  objects: readonly OfferedObject[]
}

/**
 * The button «Create» with a menu of objects, for a bar of the application. An
 * object is there when it has a route of a new record and the user has the
 * right, by the rule of the list; without such objects there is no button.
 */
export function CreateMenu(props: CreateMenuProps): ReactElement | null {
  const { message } = useTexts()
  const creates = useOfferedCreates(props.objects)
  const label = message("action.create")
  return createElement(Menu, {
    label,
    action: "create-menu",
    button: createElement(
      Fragment,
      null,
      createElement(Plus, { size: 16, "aria-hidden": true }),
      createElement("span", { className: "simetra-create-menu__text" }, label),
      createElement(ChevronDown, {
        className: "simetra-create-menu__text",
        size: 14,
        "aria-hidden": true,
      })
    ),
    items: creates.map(({ object, title, icon, reason, create }) => ({
      id: object,
      label: title,
      icon,
      disabled: reason !== undefined,
      note: reason,
      onSelect: create,
    })),
  })
}
