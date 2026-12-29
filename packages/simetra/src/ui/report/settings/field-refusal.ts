import {
  LIMIT_REASONS,
  reportComputedBeyond,
  reportIsComputed,
  type ReportSettings,
} from "simetra/model"
import type { TextOptions } from "simetra/ui/model"
import type { useTexts } from "../../messages"
import { computedRefusal } from "../computed-refusal"
import type { ReportOf } from "../report-fields"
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
  message: ReturnType<typeof useTexts>["message"],
  of: ReportOf,
  options: TextOptions
): string | undefined {
  const next = structureWith(settings.parts, key, insert, field)
  if (next === undefined) return undefined
  const why = structureRefusal(settings, next.parts)
  if (why === undefined)
    return computedLimit(
      settings,
      { ...settings, parts: next.parts },
      field,
      message,
      of,
      options
    )
  if (why.by !== "duplicate") return limitText(why.by, message)
  // Нове поле нижче — такого вже досить над ним, вище — воно стоїть під ним.
  if (!why.across)
    return message(
      why.key === next.selected ? "report.twiceAbove" : "report.twiceBelow"
    )
  const item = structureOf(settings.parts).get(key)
  return message(
    item !== undefined && "side" in item && item.side === "cols"
      ? "report.twiceRows"
      : "report.twiceCols"
  )
}

/**
 * Why `next` settings have more fields worked out by code than a report takes, in
 * words that name the taken `field`; `undefined` — the field adds none, so a
 * field already in the report may be taken again or put instead of another.
 */
export function computedLimit(
  settings: ReportSettings,
  next: ReportSettings,
  field: StructureField,
  message: ReturnType<typeof useTexts>["message"],
  of: ReportOf,
  options: TextOptions
): string | undefined {
  const isComputed = reportIsComputed(of.report)
  if (
    !isComputed(field.field) ||
    reportComputedBeyond(next, isComputed).length <=
      reportComputedBeyond(settings, isComputed).length
  )
    return undefined
  // Суд вказує на перше зайве місце за деревом, а воно буває чужим: слова — про
  // вибране поле.
  const reason = LIMIT_REASONS.reportComputedFields
  return computedRefusal(
    of,
    { reason, path: ["field"], body: field },
    message,
    options
  )
}
