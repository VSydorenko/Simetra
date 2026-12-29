import { uuid } from "../helpers"
import { kitchenSink } from "./kitchen-sink"
import { REPORT_FILE } from "./report-path"

/** Поле, значення якого рахує код застосунку. */
export const COMPUTED_FIELD = uuid(792_001)
export const REPORT_MODULE = "reports/StockFlow/StockFlow.module.ts"

export interface ComputedField {
  of: string[]
  type: Record<string, unknown>
}

/** Повна фікстура, де звіт має поле `segment` з коду, і модуль поруч. */
export function reportComputedFiles(
  computed: Partial<ComputedField> = {},
  rest: Record<string, unknown> = {}
): Map<string, string> {
  const files = kitchenSink()
  const report = JSON.parse(files.get(REPORT_FILE)!) as { fields: object[] }
  report.fields.push({
    ...{ id: COMPUTED_FIELD, name: "segment" },
    computed: {
      of: ["item"],
      type: { type: "String", length: 20 },
      ...computed,
    },
    ...rest,
  })
  return files
    .set(REPORT_FILE, JSON.stringify(report))
    .set(REPORT_MODULE, "export default {}")
}
