import type { ReportSettings } from "simetra/model"
import type { useTexts } from "../../messages"
import {
  structureOf,
  structureRefusal,
  structureWith,
  type StructureField,
  type StructureInsert,
} from "./structure"
import { limitText } from "./structure-tree"

/**
 * Why the field cannot stand there, in words; `undefined` — it can. The rest of the
 * settings is judged when the report is formed. `parts` of the settings have keys
 * (`withKeys`), and `key` is the one of the selected item.
 */
export function fieldRefusal(
  settings: ReportSettings,
  key: string,
  insert: StructureInsert,
  field: StructureField,
  message: ReturnType<typeof useTexts>["message"]
): string | undefined {
  const next = structureWith(settings.parts, key, insert, field)
  const why = next && structureRefusal(settings, next.parts)
  if (why === undefined) return undefined
  if (why.by !== "duplicate") return limitText(why.by, message)
  // Нове поле нижче — такого вже досить над ним, вище — воно стоїть під ним.
  if (!why.across)
    return message(
      why.key === next!.selected ? "report.twiceAbove" : "report.twiceBelow"
    )
  const item = structureOf(settings.parts).get(key)
  return message(
    item !== undefined && "side" in item && item.side === "cols"
      ? "report.twiceRows"
      : "report.twiceCols"
  )
}
