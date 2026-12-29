import {
  jsonbBuildObject,
  quoteIdent as q,
  type PhysicalColumn,
} from "simetra/model"
import { sqlLiteral } from "./stages/model"

/**
 * Рядок як `jsonb` з явного переліку колонок моделі: єдиний спосіб віддати рядок
 * назовні — і у відповіді ядра команд, і в журналі прав. Цілий рядок
 * (`to_jsonb(r.*)`) виніс би й колонку, яка в таблиці є, а в моделі — ні: стару,
 * що чекає прибирання. `cast` — приведення значення (`::text`).
 */
export const rowImage = (
  row: string,
  columns: readonly PhysicalColumn[],
  cast: (column: PhysicalColumn) => string = () => ""
): string =>
  jsonbBuildObject(
    columns.map((c) => `${sqlLiteral(c.name)}, ${row}.${q(c.name)}${cast(c)}`)
  )
