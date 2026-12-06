import {
  NUMBERS_TABLE,
  REGISTRY_LIST,
  numberedTables,
  registrySelect,
  registrySourceOf,
  type CompiledModel,
} from "simetra/compiler"

/**
 * Обслуговування реєстру номерів (нумерація §5.2): разовий SQL з моделі, а не
 * функції бази. Вибірка рядків реєстру з таблиці об'єкта — той самий фрагмент
 * `registrySelect`, що беруть кроки плану (задача 4); тригер ділить із ним
 * `periodFrom`, `NUMBER_PATTERNS` і `REGISTRY_COLUMNS`, тож другої копії немає.
 * Оператор виконує текст від власника в одній транзакції.
 */

/** Об'єкти з нумерацією за id; невідомий — відмова при рендері, без SQL. */
function sourcesOf(model: CompiledModel) {
  return numberedTables(
    model.physical,
    model.contracts.numbering,
    model.objects
  ).map((entry) => registrySourceOf(entry, model.project.timezone))
}

const uuid = (id: string) => `'${id.replaceAll("'", "''")}'::uuid`

/**
 * Renders a read-only query of the discrepancies between the registry and the
 * object tables, as rows `(object, row_id, problem)`: `missing` (a table row
 * without a registry row), `orphan` (a registry row without a table row, also
 * of an object no longer in the model) and `mismatch` (another numerator,
 * scope, period, number or `unique`). Without `object` it covers every
 * numbered object; an unknown object throws, rendering no SQL.
 */
export function renderNumbersVerify(
  model: CompiledModel,
  object?: string
): string {
  const all = sourcesOf(model)
  const chosen =
    object === undefined ? all : all.filter((s) => s.objectId === object)
  if (object !== undefined && chosen.length === 0)
    throw new Error(`numbering: object ${object} has no numbering in the model`)
  const parts = chosen.map((source) =>
    [
      "SELECT COALESCE(e.object, r.object) AS object, COALESCE(e.row_id, r.row_id) AS row_id,",
      "  CASE WHEN r.row_id IS NULL THEN 'missing' WHEN e.row_id IS NULL THEN 'orphan' ELSE 'mismatch' END AS problem",
      `FROM (${registrySelect(source)}) AS e (${REGISTRY_LIST})`,
      `FULL JOIN (SELECT * FROM ${NUMBERS_TABLE} AS n WHERE n.object = ${uuid(source.objectId)}) AS r ON r.row_id = e.row_id`,
      "WHERE r.row_id IS NULL OR e.row_id IS NULL",
      "  OR (e.numerator, e.scope, e.period, e.number, e.uniq)",
      "    IS DISTINCT FROM (r.numerator, r.scope, r.period, r.number, r.uniq)",
    ].join("\n")
  )
  if (object === undefined) {
    const known = all.map((s) => uuid(s.objectId)).join(", ")
    parts.push(
      [
        "SELECT r.object, r.row_id, 'orphan' AS problem",
        `FROM ${NUMBERS_TABLE} AS r`,
        known === "" ? "" : `WHERE r.object <> ALL (ARRAY[${known}])`,
      ]
        .filter((l) => l !== "")
        .join("\n")
    )
  }
  return `${parts.join("\nUNION ALL\n")};`
}

/**
 * Renders the one-off SQL that rebuilds the registry rows of one object: the
 * object's rows are deleted and selected again from its table with the shared
 * registry select. Locks: `SHARE` on the object table, then `SHARE ROW
 * EXCLUSIVE` on the registry (the order the trigger writes in). Run it in one
 * transaction as the owner. A duplicate number fails on `numbers_unique`.
 * Throws for an object without numbering in the model, rendering no SQL.
 */
export function renderNumbersRebuild(
  model: CompiledModel,
  object: string
): string {
  const source = sourcesOf(model).find((s) => s.objectId === object)
  if (source === undefined)
    throw new Error(`numbering: object ${object} has no numbering in the model`)
  return [
    `LOCK TABLE ${source.table} IN SHARE MODE;`,
    `LOCK TABLE ${NUMBERS_TABLE} IN SHARE ROW EXCLUSIVE MODE;`,
    `DELETE FROM ${NUMBERS_TABLE} AS n WHERE n.object = ${uuid(object)};`,
    `INSERT INTO ${NUMBERS_TABLE} (${REGISTRY_LIST}) ${registrySelect(source)};`,
  ].join("\n")
}
