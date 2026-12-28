import { createElement, useMemo, type ReactElement } from "react"
import { useCanEach } from "simetra/data/react"
import { useCatalogIndex } from "../../catalog"
import { useTexts } from "../../messages"
import { actionColumns, fieldTitle, reportColumns } from "../report-fields"
import type { ReportScreen } from "../use-report-screen"
import { fieldChoices, type FieldChoices } from "./field-choice"
import { fieldSign, wayText } from "./field-window"
import { FieldSteps } from "./setting-glyphs"
import type { SettingsRefusal } from "./settings-tabs"
import {
  structureKeyAt,
  type StructureItem,
  type StructureParts,
} from "./structure"
import { ITEM_SIGNS, type StructureFace } from "./structure-tree"
import type { TableName } from "./tab-parts"

// TODO(#1716): REPORT_PATH_MAX, щойно вона є в T0.
const PATH_MAX = 6

/** The fields a person may take, by the rights of the moment. */
export function useFieldChoices({
  entry,
  titleOf,
}: ReportScreen): FieldChoices {
  const { message } = useTexts()
  const catalog = useCatalogIndex()
  const objects = useMemo(() => [...catalog.byId.values()], [catalog])
  const answers = useCanEach(
    "read",
    objects.map(({ kind, name }) => ({ object: `${kind}.${name}` }))
  )
  return useMemo(() => {
    const of = { report: entry, catalog }
    // «Ще невідомо» — не «заборонено»: закритий лише об'єкт без жодного права.
    const closed = new Set(
      objects.flatMap(({ id }, i) => (answers[i] === "denied" ? id : []))
    )
    const words = { title: titleOf, message }
    return fieldChoices({
      ...{ ...of, depth: PATH_MAX, titleOf },
      hasRecorder: actionColumns(of).size === reportColumns(of).size,
      isReadable: ({ id }) => !closed.has(id),
      wordOf: (standard, step) =>
        fieldTitle(entry, { field: `${entry.id}#${standard}`, step }, words),
    })
    // `titleOf` екрана нова на кожен рендер, а каже те саме: мова в `message`.
  }, [entry, catalog, objects, answers, message])
}

/** How the tree calls every item, with its sign and its refusal. */
export function useStructureFaces(
  { entry, titleOf }: ReportScreen,
  choices: FieldChoices,
  names: readonly TableName[],
  parts: StructureParts,
  refusals: readonly SettingsRefusal[]
): (item: StructureItem) => StructureFace {
  const { message } = useTexts()
  const refused = new Map<string, string>()
  for (const { path, text } of refusals) {
    if (path[0] !== "parts") continue
    const key = structureKeyAt(parts, path)
    if (!refused.has(key)) refused.set(key, text)
  }
  const sign = (glyph: typeof ITEM_SIGNS.report): ReactElement =>
    createElement(glyph, { size: 15, "aria-hidden": true })
  return (item) => {
    const refusal = refused.get(item.key)
    switch (item.kind) {
      case "report":
        return {
          name: message("report.wholeReport"),
          sign: sign(ITEM_SIGNS.report),
        }
      case "part":
        return {
          name: names[item.at]!.title,
          sign: sign(
            item.part.cols === undefined ? ITEM_SIGNS.list : ITEM_SIGNS.table
          ),
          refusal,
        }
      case "side":
        return {
          name: message(
            item.side === "cols" ? "report.colsSide" : "report.rowsSide"
          ),
          refusal,
        }
      case "field": {
        const choice = choices.find(item.field)
        const declared = entry.fields.find(({ id }) => id === item.field.field)
        // Чого немає в каталозі чи закрито людині, не називаємо: ані `id`, ані
        // назви об'єкта.
        if (choice === undefined && declared === undefined)
          return {
            name: message("report.goneAccess"),
            sign: createElement(FieldSteps, { size: 15 }),
            refusal: refusal ?? message("report.unavailable"),
          }
        return {
          name: declared === undefined ? wayText(choice!) : titleOf(declared),
          sign:
            choice?.standard === undefined
              ? createElement(FieldSteps, { size: 15 })
              : fieldSign(choice),
          refusal,
        }
      }
    }
  }
}
