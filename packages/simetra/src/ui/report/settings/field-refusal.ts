import {
  LIMIT_REASONS,
  reportComputedBeyond,
  reportComputedPlaces,
  reportIsComputed,
  reportNodeFields,
  type ReportSettings,
} from "simetra/model"
import type { TextOptions } from "simetra/ui/model"
import type { useTexts } from "../../messages"
import { computedRefusal } from "../computed-refusal"
import type { ReportOf } from "../report-fields"
import { setStructure, type SettingsDraft } from "./settings-draft"
import {
  structureOf,
  structureRefusal,
  structureWith,
  type StructureField,
  type StructureInsert,
} from "./structure"
import { limitText, PAIR_WORDS } from "./structure-tree"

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
      // Та сама вставка, що й по «Вибрати»: порядок за полем, якого не стало,
      // вона прибирає. Решти чернетки вона не читає.
      setStructure({ settings } as SettingsDraft, next).settings,
      field,
      message,
      of,
      options
    )
  if (why.by === "pair") return message(PAIR_WORDS[why.standard])
  if (why.by !== "duplicate") return limitText(why.by, message)
  const item = structureOf(settings.parts).get(key)
  // Поле вже може бути серед полів самого рядка; «Замінити» забирає лише перше.
  if (
    (insert === "instead" || insert === "beside") &&
    item?.kind === "field" &&
    reportNodeFields(item.field)
      .slice(insert === "instead" ? 1 : 0)
      .some((one) => one.field === field.field)
  )
    return message("report.twiceHere")
  // Нове поле нижче — такого вже досить над ним, вище — воно стоїть під ним.
  if (!why.across)
    return message(
      why.key === next.selected ? "report.twiceAbove" : "report.twiceBelow"
    )
  return message(
    item !== undefined && "side" in item && item.side === "cols"
      ? "report.twiceRows"
      : "report.twiceCols"
  )
}

/**
 * Why `next` settings have more fields worked out by code than a report takes, in
 * words that name the taken `field`; `undefined` — the settings are within the
 * limit, or the field already stands in them: it may be taken again.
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
    reportComputedPlaces(settings, isComputed).some(
      ({ ref }) => ref === field.field
    ) ||
    reportComputedBeyond(next, isComputed).length === 0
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
