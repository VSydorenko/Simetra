import { Maximize2 } from "lucide-react"
import {
  createElement,
  useEffect,
  useMemo,
  useRef,
  type ReactElement,
} from "react"
import { useCatalogEntry } from "../catalog"
import { useTexts } from "../messages"
import {
  NavigationProvider,
  useNavigation,
  type ExitGuard,
  type NavigationAdapter,
} from "../navigation"
import { Button } from "../primitives/button"
import { Dialog } from "../primitives/dialog"
import { CardHost } from "./card-host"

export interface CardWindowProps {
  /** Logical object name `"<kind>.<name>"`. */
  object: string
  /** The row key. */
  id: string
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
 * The standard card of an existing row ({@link CardHost}) in a modal window,
 * open while it is rendered. `Esc`, a press outside and «Close» go through the
 * exit guard of the card. Needs what `CardHost` needs.
 */
export function CardWindow(props: CardWindowProps): ReactElement {
  const { object, id, onClose, onOpenPage, finalFocus } = props
  const entry = useCatalogEntry(object)
  const { message, title } = useTexts()
  const outer = useNavigation()
  // Сторож картки один: його питає і блокувальник історії, і закриття вікна.
  const guard = useRef<ExitGuard | undefined>(undefined)
  const inner = useMemo<NavigationAdapter>(
    () => ({
      ...outer,
      useExitGuard(own) {
        useEffect(() => {
          guard.current = own
          return () => {
            guard.current = undefined
          }
        }, [own])
        outer.useExitGuard(own)
      },
    }),
    [outer]
  )
  return createElement(
    Dialog,
    {
      label: title(`catalog.${object}`, entry.title, entry.name),
      onClose() {
        if (guard.current?.inApp(onClose, "link") !== "stay") onClose()
      },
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
    createElement(
      NavigationProvider,
      { adapter: inner },
      createElement(CardHost, { object, id })
    )
  )
}
