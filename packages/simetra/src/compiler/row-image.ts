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
 *
 * Порожній запис дає тут об'єкт із порожніх полів, а не `NULL`: де запису
 * може не бути, потрібен {@link imageOrNull}.
 */
export const rowImage = (
  row: string,
  columns: readonly PhysicalColumn[],
  cast: (column: PhysicalColumn) => string = () => ""
): string =>
  jsonbBuildObject(
    columns.map((c) => `${sqlLiteral(c.name)}, ${row}.${q(c.name)}${cast(c)}`)
  )

/**
 * Образ рядка, якого може не бути (бік `FULL JOIN`, рядок, якого
 * політика не показала): без ключа — SQL `NULL`, як у `to_jsonb` порожнього запису.
 */
export const imageOrNull = (row: string, key: string, image: string): string =>
  `CASE WHEN ${row}.${q(key)} IS NULL THEN NULL ELSE ${image} END`
