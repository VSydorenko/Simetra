import {
  LIMIT_REASONS,
  REPORT_COMPUTED_FAILED,
  REPORT_COMPUTED_FIELDS_MAX,
  REPORT_COMPUTED_OBJECTS_MAX,
  reportCellAttribute,
} from "simetra/model"
import { numberText, type MessageKey, type TextOptions } from "simetra/ui/model"
import type { useTexts } from "../messages"
import { fieldTitle, type ReportOf } from "./report-fields"

/** Відмови поля, яке рахує код: слова й межа, яку вони називають. */
const COMPUTED: ReadonlyMap<unknown, readonly [MessageKey, number?]> = new Map<
  unknown,
  readonly [MessageKey, number?]
>([
  [
    LIMIT_REASONS.reportComputedObjects,
    ["report.computedObjects", REPORT_COMPUTED_OBJECTS_MAX],
  ],
  [
    LIMIT_REASONS.reportComputedFields,
    ["report.computedFields", REPORT_COMPUTED_FIELDS_MAX],
  ],
  [REPORT_COMPUTED_FAILED, ["report.computedFailed"]],
])

/**
 * Why a field computed by code is refused, for the numbers and for the window;
 * `undefined` — another reason, or the place names no such field any more.
 */
export function computedRefusal(
  of: ReportOf,
  /** `body` — what `path` starts from: the settings may have changed since. */
  given: { reason: unknown; path: readonly PropertyKey[]; body: unknown },
  message: ReturnType<typeof useTexts>["message"],
  options: TextOptions
): string | undefined {
  const [words, limit] = COMPUTED.get(given.reason) ?? []
  const ref = given.path.reduce<unknown>(
    (at, key) => (at as Record<PropertyKey, unknown> | undefined)?.[key],
    given.body
  )
  const field = of.report.fields.find(({ id }) => id === ref)
  if (words === undefined || field === undefined || !("computed" in field))
    return undefined
  const named = (one: string) => fieldTitle(of, { field: one }, options)
  return message(words, {
    ...{ field: named(field.id), object: named(field.computed.of) },
    limit: numberText(reportCellAttribute(field.id), limit ?? 0, options),
  })
}
