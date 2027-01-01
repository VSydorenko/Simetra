import { periodFrom, quoteIdent, type NumberPeriodicity } from "simetra/model"
import { NUMBER_COUNTERS, NUMBERS } from "./platform/numbering-tables"
import { sqlLiteral } from "./stages/model"

/**
 * Єдине джерело SQL нумерації (`docs/architecture/numbering.md` «Лічильник і
 * реєстр номерів»): розбір номера, межа лічильника, вираз періоду й таблиці
 * служби. Його беруть спільні функції тригерів, кроки плану й функції
 * обслуговування; другої копії розбору чи вибірки немає, бо розбіжність між
 * тригером і планом дала б номер, який реєстр бачить інакше, ніж тригер.
 */

/** Лічильник і реєстр у запитах: кваліфіковані, бо `search_path` порожній. */
export const COUNTERS_TABLE = `${NUMBER_COUNTERS.schema}.${NUMBER_COUNTERS.name}`
export const NUMBERS_TABLE = `${NUMBERS.schema}.${NUMBERS.name}`

/** Найбільше значення `bigint`: більші кінцеві цифри лічильник не просувають. */
export const COUNTER_MAX = "9223372036854775807"

/** Ключ `ON CONFLICT` лічильника: арбітр — унікальне обмеження таблиці. */
export const COUNTER_KEY = "numerator, scope, period, prefix"

/**
 * Розбір номера на префікс і число: рядковий — кінцеві цифри й усе перед
 * ними, числовий — префікс `''` і число. `[0-9]`, не `\d`: клас `\d`
 * залежить від локалі. Рядок без кінцевих цифр дає `NULL` — лічильник не
 * просувається.
 */
export const NUMBER_PATTERNS = {
  String: "^(.*?)([0-9]+)$",
  Number: "^()([0-9]+)$",
} as const

/** Вираз вибору шаблону за значенням типу номера (`v_numeric` — числовий). */
export const patternExpression = (numeric: string): string =>
  `CASE WHEN ${numeric} THEN ${sqlLiteral(NUMBER_PATTERNS.Number)} ELSE ${sqlLiteral(NUMBER_PATTERNS.String)} END`

/**
 * Одиниця усічення періоду для `date_trunc` (аргумент тригера); без
 * періодичності — порожній рядок. Те саме значення, що `PeriodUnit` моделі.
 */
export const PERIOD_UNITS: Record<NumberPeriodicity, string> = {
  None: "",
  Year: "year",
  Quarter: "quarter",
  Month: "month",
  Day: "day",
}

/**
 * Період дати в тілі тригера: той самий вираз, що `truncatedPeriodExpression`
 * моделі (спільний `periodFrom`), але одиниця й пояс — аргументи тригера
 * (`TG_ARGV[3]`, `TG_ARGV[4]`), дата — `TG_ARGV[6]` рядка. Беруть обидва тіла й
 * функції обслуговування.
 */
export const periodExpression = (row: string): string =>
  periodFrom(
    `(${row} ->> TG_ARGV[6])::timestamp with time zone`,
    "TG_ARGV[3]",
    "TG_ARGV[4]"
  )

/** Колонки рядка реєстру в порядку значень вставки. */
export const REGISTRY_COLUMNS = [
  "object",
  "row_id",
  "numerator",
  "scope",
  "period",
  "number",
  "uniq",
] as const

/**
 * Джерело рядків реєстру в таблиці об'єкта: усе, що потрібно, аби вибрати їх
 * тим самим способом, яким пише тригер реєстру (`number_registry`).
 */
export interface RegistrySource {
  /** Кваліфікована таблиця об'єкта (вже з лапками). */
  table: string
  objectId: string
  numeratorId: string
  /** Числовий номер: канонічний текст — `n::text`, порожнього рядка немає. */
  numeric: boolean
  unique: boolean
  /** Одиниця усічення періоду (`PERIOD_UNITS`); порожня — без періоду. */
  unit: string
  timezone: string
  columns: { id: string; number: string; date?: string; scope?: string }
}

const ident = (name: string): string => `t.${quoteIdent(name)}`

/**
 * Вибірка рядків реєстру з таблиці об'єкта в порядку `REGISTRY_COLUMNS`: ті
 * самі рядки, що дав би тригер реєстру (непорожній номер; період із дати за
 * поясом проєкту через `periodFrom`). Її беруть разовий SQL перебудови й
 * перевірки (T2, `schema/numbering-maintenance.ts`) і кроки плану
 * застосування. Тригер реєстру вибірки не бере, а ділить із нею
 * `periodFrom`, `NUMBER_PATTERNS` і `REGISTRY_COLUMNS`.
 */
export function registrySelect(source: RegistrySource): string {
  const { columns } = source
  const period =
    source.unit === ""
      ? "NULL::date"
      : periodFrom(
          `${ident(columns.date ?? "")}::timestamp with time zone`,
          sqlLiteral(source.unit),
          sqlLiteral(source.timezone)
        )
  const number = ident(columns.number)
  return [
    `SELECT ${sqlLiteral(source.objectId)}::uuid, ${ident(columns.id)},`,
    `${sqlLiteral(source.numeratorId)}::uuid,`,
    `${columns.scope === undefined ? "NULL::uuid" : ident(columns.scope)},`,
    `${period}, ${number}::text, ${source.unique ? "true" : "false"}`,
    `FROM ${source.table} AS t`,
    `WHERE ${number} IS NOT NULL${source.numeric ? "" : ` AND ${number}::text <> ''`}`,
  ].join(" ")
}

/**
 * Видалення рядків реєстру об'єкта: перший оператор перебудови. Однаковий у
 * разовому SQL обслуговування й у кроках плану застосування (нумерація
 * «Обслуговування», «План застосування»).
 */
export const registryDelete = (objectId: string): string =>
  `DELETE FROM ${NUMBERS_TABLE} AS n WHERE n.object = ${sqlLiteral(objectId)}::uuid`

/** Наповнення реєстру об'єкта вибіркою `registrySelect`, без `ON CONFLICT`: дубль — `23505` індексу. */
export const registryInsert = (source: RegistrySource): string =>
  `INSERT INTO ${NUMBERS_TABLE} (${REGISTRY_LIST}) ${registrySelect(source)}`

/**
 * Чи доводить номер свій лічильник до межі: наступний за ним не вміщається в
 * довжину, і призначення відмовило б (`number_assign`).
 */
export const numberExhausts = (
  number: string,
  type: keyof typeof NUMBER_PATTERNS,
  length: number
): string =>
  `EXISTS (SELECT 1 FROM pg_catalog.regexp_match(${number}, ${sqlLiteral(NUMBER_PATTERNS[type])}) AS x(m) WHERE (x.m)[2]::numeric <= ${COUNTER_MAX} AND pg_catalog.char_length(((x.m)[2]::numeric + 1)::text) > ${length} - pg_catalog.char_length((x.m)[1]))`

/**
 * Засів лічильника нумератора з реєстру для плану застосування: лічильник
 * лише росте (`GREATEST`). Шаблон розбору — за типом контракту: числовий
 * номер не дає зайвого ключа з префіксом `-`, на відміну від перезасіву, що
 * типу не знає.
 */
export const numeratorSeed = (
  numeratorId: string,
  type: keyof typeof NUMBER_PATTERNS
): string =>
  seedStatement(
    seedSelect(
      sqlLiteral(NUMBER_PATTERNS[type]),
      `n.numerator = ${sqlLiteral(numeratorId)}::uuid`
    ),
    "greatest"
  )

/**
 * Засів лічильника з реєстру: найбільше число кожного ключа (нумератор,
 * скоуп, період, префікс) за розбором номера. Число понад `bigint` ключа не
 * просуває (як у тригері). `pattern` — SQL-вираз шаблону розбору
 * (`NUMBER_PATTERNS` чи `patternExpression`): реєстр не зберігає тип номера,
 * тож засів з нього бере рядковий шаблон, який для цифрового тексту дає той
 * самий розбір; `where` звужує рядки реєстру (`n` — реєстр).
 */
export function seedSelect(pattern: string, where = "true"): string {
  const last = `max(CASE WHEN (x.m)[2]::numeric <= ${COUNTER_MAX} THEN (x.m)[2]::bigint END)`
  return [
    `SELECT n.numerator, n.scope, n.period, (x.m)[1] AS prefix, ${last} AS last_value`,
    `FROM ${NUMBERS_TABLE} AS n`,
    `CROSS JOIN LATERAL (SELECT regexp_match(n.number, ${pattern}) AS m) AS x`,
    `WHERE x.m IS NOT NULL AND ${where}`,
    `GROUP BY n.numerator, n.scope, n.period, (x.m)[1]`,
    `HAVING ${last} IS NOT NULL`,
  ].join(" ")
}

/**
 * Запис засіву в лічильник. `greatest` — лічильник лише росте (план
 * застосування: автоматичний номер не мусить повторити виданий); `assign` —
 * лічильник дорівнює реєстру, тож після виправлення номера може й зменшитись
 * (перезасів оператором).
 */
export function seedStatement(
  select: string,
  mode: "greatest" | "assign"
): string {
  const value =
    mode === "greatest"
      ? "GREATEST(c.last_value, EXCLUDED.last_value)"
      : "EXCLUDED.last_value"
  return [
    `INSERT INTO ${COUNTERS_TABLE} AS c (numerator, scope, period, prefix, last_value)`,
    select,
    `ON CONFLICT (${COUNTER_KEY}) DO UPDATE SET last_value = ${value}`,
  ].join(" ")
}

/** Перелік колонок реєстру для `INSERT`. */
export const REGISTRY_LIST = REGISTRY_COLUMNS.join(", ")
