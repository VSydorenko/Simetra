import { createElement, type ReactElement, type ReactNode } from "react"
import type { CatalogEntryAttribute } from "simetra/model"
import { isLongText, isNumeric } from "../fields"

/**
 * The place of a value in the card, for a field and for a cell of a line.
 */
// Найменша висота слота однакова для контрола, показу й скелетона: зміна
// редагованості чи дочитування не рухає сусідів. Довге значення в показі
// переноситься: інакше картку лише для читання не прочитати до кінця.
export function ValueBox(props: {
  attribute: CatalogEntryAttribute
  /** The value is only shown: no control and no skeleton in its place. */
  view: boolean
  children?: ReactNode
}): ReactElement {
  const { attribute, view, children } = props
  return createElement(
    "div",
    {
      className: [
        "simetra-card__value",
        isLongText(attribute) ? "simetra-card__value--long" : "",
        view ? "simetra-card__value--view" : "",
      ]
        .filter(Boolean)
        .join(" "),
      "data-numeric": isNumeric(attribute) ? "" : undefined,
    },
    children
  )
}
