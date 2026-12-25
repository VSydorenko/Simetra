import { createElement, Fragment, useRef, type ReactElement } from "react"
import { useCan } from "simetra/data/react"
import type { CatalogEntry } from "simetra/model"
import { useTexts } from "../messages"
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
}): ReactElement | null {
  const { object, entry } = props
  const { message, title } = useTexts()
  const create = useNavigation().newCard(object)
  const { scope, missing } = useNewRecordScope(entry)
  const can = useCan("create", object, { scope: scope ?? null })
  // Подвійний натиск — один перехід: другий додав би зайвий запис історії.
  const going = useRef(false)
  if (create === undefined || entry.operationFacts?.create === undefined)
    return null
  // Доки скоупу немає, право питати нема про що.
  if (missing === undefined && can === "denied") return null
  return createElement(
    Fragment,
    null,
    createElement(
      Button,
      {
        "data-action": "create",
        disabled: missing !== undefined || can === "awaiting-snapshot",
        onClick: () => {
          if (going.current) return
          going.current = true
          // Перехід, якого сторож не пустив, лишає список на місці.
          setTimeout(() => (going.current = false), 500)
          create()
        },
      },
      message("action.create")
    ),
    missing === undefined
      ? null
      : createElement(
          "span",
          { "data-hint": "scope-missing" },
          `${message("state.chooseScope")}: ${title(
            `catalog.${missing.kind}.${missing.name}`,
            missing.title,
            missing.name
          )}`
        )
  )
}
