import { createElement, type ReactElement } from "react"
import type { CatalogEntryReport } from "simetra/model"
import { useFieldChoices } from "./use-structure"
import { FieldWindow } from "./field-window"
import type { StructureField } from "./structure"

/**
 * Any field for an action on a cell, in the window the settings choose with. The
 * rights are asked only while it is open.
 */
export function OtherField(props: {
  entry: CatalogEntryReport
  title: string
  refusalOf(this: void, field: StructureField): string | undefined
  onTake(this: void, field: StructureField): void
  onClose(this: void): void
}): ReactElement {
  const { entry, title, refusalOf, onTake, onClose } = props
  return createElement(FieldWindow, {
    ...{ title, onClose, choices: useFieldChoices({ entry }) },
    refusalOf: ({ field }) => field && refusalOf(field),
    onTake: ({ field }) => onTake(field!),
  })
}
