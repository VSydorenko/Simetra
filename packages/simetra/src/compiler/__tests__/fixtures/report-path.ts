import { uuid } from "../helpers"
import { kitchenSink } from "./kitchen-sink"

export const REPORT_FILE = "reports/StockFlow/StockFlow.meta.json"

/** Поле, яке бере реквізит товару, а не сам товар. */
export const PATH_FIELD = uuid(791_001)

/**
 * Повна фікстура, де звіт групує за реквізитом цілі виміру: `from` поля —
 * шлях `path`. Повна, бо каталог звітів буває лише з функціями прав.
 */
export function reportPathFiles(
  path: string | string[] = ["item", "itemSku"]
): Map<string, string> {
  const files = kitchenSink()
  const report = JSON.parse(files.get(REPORT_FILE)!) as { fields: object[] }
  report.fields.push({ id: PATH_FIELD, name: "through", from: { stock: path } })
  return files.set(REPORT_FILE, JSON.stringify(report))
}
