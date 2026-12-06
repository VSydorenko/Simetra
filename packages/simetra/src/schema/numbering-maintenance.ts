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
 * `registrySelect`, що пише кроки плану й тригер, тож другої копії немає.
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
 * Запит розбіжностей реєстру з таблицями `(object, row_id, problem)`:
 * `missing` — рядок шапки без запису, `orphan` — запис без рядка (зокрема
 * об'єкта, якого вже немає в моделі), `mismatch` — інший нумератор, скоуп,
 * період, номер чи `unique`. Без `object` — усі об'єкти моделі.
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
 * Перебудова реєстру об'єкта: рядки об'єкта видаляються й вибираються з
 * таблиці знову. Замки: `SHARE` на таблиці об'єкта (записи шапки стають у
 * чергу, поки реєстр не збігся), потім `SHARE ROW EXCLUSIVE` на реєстрі
 * (записи інших таблиць нумератора не вставлять номер, який вибірка ще
 * побачить) — у порядку, в якому пише тригер. Виконувати в одній транзакції
 * (`LOCK` поза нею відмовляє). Дублікат валить індекс `numbers_unique`.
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
