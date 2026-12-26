import { createElement, type ReactElement, type ReactNode } from "react"
import type { Filter } from "simetra/model"
import { HostWindow } from "../card/host-window"
import { useCatalogEntry } from "../catalog"
import { useTexts } from "../messages"
import type { DialogProps } from "../primitives/dialog"
import { SelectedScopeProvider, type SelectedScope } from "../selected-scope"
import { PickList, type ListCreate, type ListPick } from "./list-host"

export interface PickWindowProps
  extends
    ListPick,
    Partial<ListCreate>,
    Pick<DialogProps, "onClose" | "finalFocus"> {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** What narrows the list, the scope too: the selected scope does not. */
  where?: Filter | undefined
  /** Without it there is no «Create». */
  onCreate?: ListCreate["onCreate"] | undefined
  /** The text the search opens with. */
  text?: string | undefined
  /** A window opened over this one. */
  children?: ReactNode
}

// Скоуп застосунку вікна не звужує: ціль іншого виду скоупу вікно показало б
// не всю, а швидкий перелік поля — всю.
const NO_SCOPE: SelectedScope = {}

/**
 * The standard list in a modal window, to pick a row of it; open while it is
 * rendered. It never opens a card and leaves the address alone. Needs what
 * `ListHost` needs; not exported from `simetra/ui`.
 */
export function PickWindow(props: PickWindowProps): ReactElement {
  const { object, where, text, onClose, finalFocus, children } = props
  const { onCreate, scope, folder, current, onPick, refusal } = props
  const entry = useCatalogEntry(object)
  const { title } = useTexts()
  return createElement(
    HostWindow,
    {
      label: title(`catalog.${object}`, entry.title, entry.name),
      onClose,
      finalFocus,
    },
    createElement(
      SelectedScopeProvider,
      { value: NO_SCOPE },
      createElement(PickList, {
        ...{ object, where, text },
        pick: { current, onPick, refusal },
        create: onCreate === undefined ? null : { onCreate, scope, folder },
      }),
      children
    )
  )
}
