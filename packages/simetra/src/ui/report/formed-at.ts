import { createElement, type ReactElement } from "react"
import type { CatalogEntryAttribute } from "simetra/model"
import { FieldView } from "../fields"

const MOMENT: CatalogEntryAttribute = {
  ...{ name: "formedAt", column: "formedAt", type: "DateTime" },
  ...{ required: false, insert: false, update: false },
}

/** When the numbers were counted, as every date with a time of the application. */
export const FormedAt = ({ moment }: { moment: string }): ReactElement =>
  createElement(FieldView, { attribute: MOMENT, value: moment })
