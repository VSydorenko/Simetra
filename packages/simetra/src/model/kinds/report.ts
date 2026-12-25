import { reportSchema, type Report } from "../schemas/report"
import { rightsDeclarationFacts } from "./rights-set"
import { keyOrderOf, type KindDefinition } from "./standard"

/**
 * Звіт — вид без сховища (спека звітів §5.1): факти «без таблиці» спільні з
 * деклараціями прав, але скоуп обов'язковий і є мітка виду, за якою тримаються
 * гранти. Дію `use` й контракт прав додають наступні задачі блоку.
 */
export const reportKind: KindDefinition = {
  ...rightsDeclarationFacts,
  kind: "Report",
  dir: "reports",
  schema: reportSchema,
  keyOrder: keyOrderOf(reportSchema),
  scope: "required",
  kindLabel: true,
  // Елементи без колонок і фізичної мітки: у даних їх називає `id`.
  idElementFields: ["sources", "fields", "measures", "variants"],
  // Без посилання в індексі канонічний знімок не збирається, а перейменування
  // регістра не бачить звіту. Який вид годиться джерелом, судять перевірки
  // звіту.
  references: (obj) =>
    (obj as Report).sources.map((source, index) => ({
      pointer: `/sources/${index}/object`,
      ref: source.object,
      role: "report.source",
      pair: false,
      polymorphic: false,
    })),
}
