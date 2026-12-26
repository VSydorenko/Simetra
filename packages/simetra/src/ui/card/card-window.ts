import { Maximize2 } from "lucide-react"
import { createElement, type ReactElement } from "react"
import { useCatalogEntry } from "../catalog"
import { useTexts } from "../messages"
import { Button } from "../primitives/button"
import { CardHost } from "./card-host"
import { HostWindow } from "./host-window"

export interface CardWindowProps {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The row key; another one replaces the card in the window that stands. */
  id: string
  /**
   * `panel` — at the right edge and not modal: the page beside it stays alive.
   * `window` by default.
   */
  view?: "window" | "panel"
  /**
   * The user closes the window and nothing entered is lost by it: the card has
   * asked, or a save in flight has succeeded. The owner stops rendering the
   * window. Until it does, one more press calls this again.
   */
  onClose(this: void): void
  /** «Open on page»; a move the exit guard of the card may stop. */
  onOpenPage(this: void): void
  /**
   * What gets the focus after the window is gone; without it or with `null` —
   * what had it before.
   */
  finalFocus?: (this: void) => HTMLElement | null
}

/**
 * The standard card of an existing row ({@link CardHost}) in a modal window or in
 * a panel, open while it is rendered. `Esc`, a press outside the window and
 * «Close» go through the exit guard of the card. Needs what `CardHost` needs.
 */
export function CardWindow(props: CardWindowProps): ReactElement {
  const { object, id, view, onClose, onOpenPage, finalFocus } = props
  const entry = useCatalogEntry(object)
  const { message, title } = useTexts()
  return createElement(
    HostWindow,
    {
      label: title(`catalog.${object}`, entry.title, entry.name),
      view,
      subject: id,
      isOverList: true,
      onClose,
      finalFocus,
      actions: createElement(
        Button,
        {
          variant: "ghost",
          onClick: onOpenPage,
          "aria-label": message("action.openPage"),
          title: message("action.openPage"),
        },
        createElement(Maximize2, { size: "1.25em", "aria-hidden": true })
      ),
    },
    createElement(CardHost, { object, id })
  )
}
