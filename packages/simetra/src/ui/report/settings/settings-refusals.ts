import {
  LIMIT_REASONS,
  canonicalReportSettings,
  reportRequestSettings,
  reportSettingsRefusals,
  reportSettingsSchema,
  type ReportStandardField,
} from "simetra/model"
import type { MessageKey, TextOptions } from "simetra/ui/model"
import type { useTexts } from "../../messages"
import { computedRefusal } from "../computed-refusal"
import { actionColumns, reportColumns, type ReportOf } from "../report-fields"
import type { ReportScreen } from "../use-report-screen"
import type { SettingsDraft } from "./settings-draft"
import type { SettingsRefusal } from "./settings-tabs"
import { PAIR_WORDS } from "./structure-tree"

const REASONS: Readonly<Record<string, MessageKey>> = {
  [LIMIT_REASONS.reportBlocksBalance]: "report.blocksBalance",
  [LIMIT_REASONS.reportRecorderUnavailable]: "report.refusedRecorder",
  [LIMIT_REASONS.reportRecorderBalance]: "report.refusedBalance",
  [LIMIT_REASONS.reportColumnsMeasure]: "report.refusedColumnsMeasure",
}

/** Чого бракує формі, словами: решту вибір людини не дає зібрати. */
function formText(
  path: readonly PropertyKey[],
  { rule, name }: Readonly<Record<string, unknown>>
): readonly [MessageKey, isInPlace?: boolean] {
  if (rule === "report.part-empty" && path[2] === "cols")
    return ["report.colsEmpty", true]
  if (rule === "report.duplicate") return ["report.sameField"]
  if (rule === "report.pair-field")
    return [PAIR_WORDS[name as ReportStandardField]]
  if (rule === "report.crossings") return ["report.tooManyBranches"]
  if (rule === "report.variant-empty") return ["report.noMeasures"]
  if (rule === "report.limits" && path.at(-1) === "measures")
    return ["report.measuresLimit"]
  return ["report.refused"]
}

/**
 * Why the report would not take the copy: its form first, then the same judge as
 * in a request. A place in words, never by an id.
 */
export function settingsRefusals(
  of: ReportOf,
  draft: SettingsDraft["settings"],
  fixed: ReportScreen["fixed"],
  message: ReturnType<typeof useTexts>["message"],
  options: TextOptions
): readonly SettingsRefusal[] {
  const entry = of.report
  // Судимо те, що піде в запит: два імені одного поля — повтор.
  const settings = canonicalReportSettings(entry, draft)
  const form = reportSettingsSchema.safeParse(settings)
  const issues =
    form.error?.issues.map((issue): SettingsRefusal => {
      const { path } = issue
      const params = (issue.code === "custom" && issue.params) || {}
      const [text, isInPlace = false] = formText(path, params)
      return { path, text: message(text), isInPlace }
    }) ?? []
  if (issues.some((one) => one.isInPlace !== true)) return issues
  const columns = reportColumns(of)
  // Закріплений відбір іде в кожен запит, тож судиться з рештою; його місце —
  // після вибраних, і шлях відмови вказує на вкладку відборів.
  const asked = {
    ...settings,
    // Порожні колонки ще заповнюють, а решту судимо й тим часом.
    parts: settings.parts.map(({ cols = [], ...part }) => ({
      ...{ ...part, ...(cols.length === 0 ? {} : { cols }) },
    })),
    ...(fixed.length === 0
      ? {}
      : { filters: [...(settings.filters ?? []), ...fixed] }),
  }
  const body = reportRequestSettings(asked)
  const judged = reportSettingsRefusals(entry, body, {
    columns,
    recorderAvailable:
      actionColumns(of).declared.size === columns.declared.size,
    // Мова не впливає на те, чи прийме умову обчислювач.
    sortLanguage: "en",
  }).map(({ path, reason }) => ({
    path,
    text:
      computedRefusal(of, { reason, path, body }, message, options) ??
      message(
        REASONS[reason ?? ""] ??
          // Місце, де стоїть поле, а причини немає: такого поля звіт не має.
          (["field", "by", "attribute"].includes(String(path.at(-1)))
            ? "report.unavailable"
            : "report.refused")
      ),
  }))
  return [...issues, ...judged]
}
