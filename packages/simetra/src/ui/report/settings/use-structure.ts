import { createElement, useMemo, type ReactElement } from "react"
import { REPORT_PATH_MAX, reportNodeFields } from "simetra/model"
import { useTextOptions, useTexts } from "../../messages"
import {
  actionColumns,
  attributeTitle,
  elementTitle,
  fieldTitle,
  isFieldGone,
  nodeTitles,
  reportColumns,
} from "../report-fields"
import type { ReportScreen } from "../use-report-screen"
import { fieldChoices, type FieldChoices } from "./field-choice"
import { fieldSign } from "./field-window"
import { FieldSteps } from "./setting-glyphs"
import type { SettingsRefusal } from "./settings-tabs"
import {
  structureKeyAt,
  type StructureField,
  type StructureItem,
  type StructureParts,
} from "./structure"
import { ITEM_SIGNS, type StructureFace } from "./structure-tree"
import { useReportOf, type TableName } from "./tab-parts"

/** The fields a person may take, by the rights of the moment. */
export function useFieldChoices({
  entry,
}: Pick<ReportScreen, "entry">): FieldChoices {
  const options = useTextOptions()
  const of = useReportOf({ entry })
  return useMemo(() => {
    const columns = reportColumns(of)
    return fieldChoices({
      ...{ ...of, columns, depth: REPORT_PATH_MAX },
      titleOf: (one, owner) =>
        owner === undefined
          ? elementTitle(entry, one, options)
          : attributeTitle(owner, one, options),
      hasRecorder: actionColumns(of).declared.size === columns.declared.size,
      wordOf: (standard, step) =>
        fieldTitle(of, { field: `${entry.id}#${standard}`, step }, options),
    })
  }, [entry, of, options])
}

/** How the tree calls every item, with its sign and its refusal. */
export function useStructureFaces(
  screen: Pick<ReportScreen, "entry">,
  choices: FieldChoices,
  names: readonly TableName[],
  parts: StructureParts,
  refusals: readonly SettingsRefusal[]
): (item: StructureItem) => StructureFace {
  const { entry } = screen
  const { message } = useTexts()
  const options = useTextOptions()
  const of = useReportOf(screen)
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
        const fields = reportNodeFields(item.field)
        // Чого немає в каталозі чи закрито людині, не називаємо: ані `id`, ані
        // назви об'єкта. Оголошене поле свою назву має, крім значення з коду: його
        // назва починається з об'єкта.
        const isUnnamed = (one: StructureField) => {
          const declared = entry.fields.find(({ id }) => id === one.field)
          return (
            choices.find(one) === undefined &&
            (declared === undefined ||
              ("computed" in declared && isFieldGone(of, declared.id)))
          )
        }
        const isGone = fields.map(isUnnamed)
        // Знак — першого: рядок стоїть на його місці.
        const choice = isGone[0] ? undefined : choices.find(fields[0]!)
        const titles = nodeTitles(of, item.field, options).map((title, i) =>
          isGone[i] ? message("report.goneAccess") : title
        )
        return {
          ...{ name: titles.join(", "), fields: titles },
          sign:
            choice?.standard === undefined
              ? createElement(FieldSteps, { size: 15 })
              : fieldSign(choice),
          refusal:
            refusal ??
            (isGone.includes(true) ? message("report.unavailable") : undefined),
        }
      }
    }
  }
}
