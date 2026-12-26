import { ArrowLeft } from "lucide-react"
import { createElement, type ReactElement } from "react"
import { useTexts } from "../messages"
import { useNavigation } from "../navigation"
import { Button } from "../primitives/button"

/**
 * The way from a card to the list it was opened from; nothing when the
 * application has no list of the object. A draft is asked about by the exit
 * guard, like at any other move.
 */
export function BackToList({
  object,
}: {
  object: string
}): ReactElement | null {
  const { message } = useTexts()
  const open = useNavigation().list(object)
  if (open === undefined) return null
  return createElement(
    "div",
    { className: "simetra-card__back" },
    createElement(
      Button,
      { variant: "ghost", onClick: open, "data-action": "list" },
      createElement(ArrowLeft, { size: "1em", "aria-hidden": true }),
      message("action.openList")
    )
  )
}
