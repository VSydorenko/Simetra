import {
  KIND_REGISTRY,
  NUMBERING_ERRORS,
  NUMBER_PREFIX_SETTING,
  PLATFORM_SCHEMA,
  keyColumn,
  makeObjectName,
  quoteIdent,
  type DatabaseProvider,
  type ObjectTable,
  type PhysicalColumn,
  type PhysicalSnapshot,
} from "simetra/model"
import { platformBeforeTriggerName } from "./before-trigger-names"
import { dollarTag } from "./movement-functions"
import type { NumberingContract, QualifiedName } from "./contracts"
import { compareStrings } from "./diagnostics"
import {
  COUNTERS_TABLE,
  COUNTER_KEY,
  COUNTER_MAX,
  NUMBERS_TABLE,
  NUMBER_PATTERNS,
  PERIOD_UNITS,
  REGISTRY_COLUMNS,
  patternExpression,
  periodExpression,
  registrySelect,
  seedSelect,
  seedStatement,
  type RegistrySource,
} from "./numbering-sql"
import type { RenderedUnit } from "./mechanics-units"
import { COMMAND_FUNCTIONS } from "./rights/command-units"
import { definerTrigger } from "./rights/definer"
import { executeGrants } from "./sql/execute-grants"
import { functionIdentity } from "./sql/identity"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"
import type { ParsedObject } from "./stages/files"
import { findStyleFreeColumn } from "./standard-column"
import { sqlLiteral } from "./stages/model"

const ASSIGN_LABEL = "simetra_number"
const REGISTRY_LABEL = "simetra_number_registry"
const UPDATE_LABEL = "simetra_number_registry_update"
const TRUNCATE_LABEL = "simetra_number_registry_truncate"

/**
 * Спільні функції тригерів нумерації (Р-К1-6): тіло фіксоване платформою й не
 * залежить від моделі, факти контракту йдуть у аргументах тригера
 * (`TG_ARGV`). Тому з'єднання з нуля впізнає тригери за формою, як
 * `simetra.touch()`, а функції в теку не потрапляють.
 */
export const NUMBER_ASSIGN_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "number_assign",
}
export const NUMBER_REGISTRY_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "number_registry",
}

/** Імена сім'ї тригерів `numbering` на основній таблиці (нумерація §5.3). */
export function numberingNames(table: QualifiedName): {
  assign: string
  registry: string
  registryUpdate: string
  registryTruncate: string
} {
  return {
    // `BEFORE`-тригер групи платформи між станом мови й штампом: відмовлений
    // запис не бере версії
    assign: platformBeforeTriggerName(table.name, ASSIGN_LABEL),
    registry: makeObjectName(table.name, undefined, REGISTRY_LABEL),
    registryUpdate: makeObjectName(table.name, undefined, UPDATE_LABEL),
    registryTruncate: makeObjectName(table.name, undefined, TRUNCATE_LABEL),
  }
}

/** Основна таблиця об'єкта з нумерацією й фізичними колонками, яких вимагає тригер. */
export interface NumberingTable {
  contract: NumberingContract
  table: ObjectTable
  columns: {
    id: string
    number: string
    /** Колонка дати: лише при періодичності. */
    date?: string
    /** Носій скоупу: лише скоуплена таблиця. */
    scope?: string
  }
}

/**
 * Таблиці з контрактом нумерації за контрактом і фізичним знімком: колонку
 * дати дає факт реєстру виду, носій скоупу — колонка зі `scopeKindId` без
 * стандартного походження (так само, як контракт виводить `scoped`).
 */
export function numberedTables(
  physical: Pick<PhysicalSnapshot, "tables">,
  contracts: readonly NumberingContract[],
  objects: readonly Pick<ParsedObject, "id" | "kind" | "data">[]
): NumberingTable[] {
  const byId = new Map(objects.map((o) => [o.id ?? "", o]))
  const result: NumberingTable[] = []
  for (const contract of contracts) {
    const table = physical.tables.find(
      (t): t is ObjectTable =>
        "objectId" in t.origin &&
        t.origin.objectId === contract.objectId &&
        t.origin.tabularSectionId === undefined &&
        t.origin.part === undefined
    )
    const object = byId.get(contract.objectId)
    if (table === undefined || object === undefined) continue
    const named = (column: PhysicalColumn | undefined, what: string) => {
      if (column === undefined)
        throw new Error(
          `internal: ${table.name} has no ${what} column for numbering`
        )
      return column.name
    }
    // Колонка дати — за визначенням реєстру виду (імена, а не тип: ефективний
    // нумератор тут не потрібен).
    const def = KIND_REGISTRY[object.kind]
    const dateDef = def
      .standardColumns(object.data, undefined)
      .find((d) => d.logicalName === def.numberingDateColumn)
    result.push({
      contract,
      table,
      columns: {
        id: named(findStyleFreeColumn(table, keyColumn(false)), "key"),
        number: contract.column,
        ...(contract.periodicity === "None"
          ? {}
          : {
              date: named(
                dateDef === undefined
                  ? undefined
                  : findStyleFreeColumn(table, dateDef),
                "date"
              ),
            }),
        ...(contract.scoped
          ? {
              scope: named(
                table.columns.find(
                  (c) =>
                    c.origin.scopeKindId !== undefined &&
                    c.origin.standard === undefined
                ),
                "scope"
              ),
            }
          : {}),
      },
    })
  }
  return result.sort(
    (a, b) =>
      compareStrings(a.table.schema, b.table.schema) ||
      compareStrings(a.table.name, b.table.name)
  )
}

const q = quoteIdent
const relation = (t: { schema: string; name: string }) =>
  `${q(t.schema)}.${q(t.name)}`

/** Аргументи `TG_ARGV` призначення (порядок — частина форми тригера). */
export const ASSIGN_ARGS = [
  "numerator",
  "type",
  "length",
  "period unit",
  "time zone",
  "number column",
  "date column",
  "scope column",
  "key column",
  "root label",
] as const
/** Аргументи `TG_ARGV` реєстру. */
export const REGISTRY_ARGS = [
  "object",
  "numerator",
  "type",
  "period unit",
  "time zone",
  "number column",
  "date column",
  "scope column",
  "key column",
  "unique",
  "unique name",
] as const

/**
 * Аргументи тригера призначення з контракту: порожній рядок — «немає»
 * (колонки дати й скоупу, мітка кореня префікса). Мітка є лише з функціями
 * прав: без них `command_current` немає (Р-К1-7).
 */
export function assignArgs(
  entry: NumberingTable,
  label: string | undefined,
  timezone: string
): string[] {
  const { contract, columns } = entry
  return [
    contract.numeratorId,
    contract.type,
    String(contract.length),
    PERIOD_UNITS[contract.periodicity],
    timezone,
    columns.number,
    columns.date ?? "",
    columns.scope ?? "",
    columns.id,
    contract.type === "String" ? (label ?? "") : "",
  ]
}

export function registryArgs(
  entry: NumberingTable,
  timezone: string
): string[] {
  const { contract, columns } = entry
  return [
    contract.objectId,
    contract.numeratorId,
    contract.type,
    PERIOD_UNITS[contract.periodicity],
    timezone,
    columns.number,
    columns.date ?? "",
    columns.scope ?? "",
    columns.id,
    String(contract.unique),
    contract.uniqueName,
  ]
}

const RAISE_CODE = NUMBERING_ERRORS.errcode

/**
 * Відмова тригера з аргументами, що називають колонку, якої рядок не має
 * (колонку скинули з-під тригера: залежності від аргументів немає). Без цього
 * номер зникав би мовчки: лічильник просувався б, а рядок не потрапляв би в
 * реєстр, скоупи зливалися б, період губився б. Повідомлення без значень рядка.
 */
const CONFIG_MESSAGE = "numbering.config"
const configCheck = (): string =>
  [
    "  IF NOT (v_row ? TG_ARGV[5]) OR NOT (v_row ? TG_ARGV[8])",
    "    OR (TG_ARGV[6] <> '' AND NOT (v_row ? TG_ARGV[6]))",
    "    OR (TG_ARGV[7] <> '' AND NOT (v_row ? TG_ARGV[7])) THEN",
    `    RAISE EXCEPTION USING ERRCODE = '${RAISE_CODE}', MESSAGE = '${CONFIG_MESSAGE}', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;`,
    "  END IF;",
  ].join("\n")

/**
 * Тіло призначення (`BEFORE INSERT OR UPDATE`): порожній номер за
 * `autonumber` дістає наступний з лічильника ключа (нумератор, скоуп, період,
 * префікс). Рядок лічильника замкнений до `COMMIT`, тож паралельні записи
 * того самого ключа йдуть по черзі. Колонки читаються з `to_jsonb(NEW)` за
 * іменами з аргументів, ім'я ніколи не потрапляє в текст SQL: динамічного SQL
 * немає. Номер записується назад `jsonb_populate_record`.
 *
 * Префікс читається з налаштування `simetra.number_prefix`, і лише коли воно
 * непорожнє й задана мітка кореня, питається контекст команди: імпорт і
 * мігратор пишуть без контексту, а строгий `command_root` відмовив би. Тож
 * кличеться безвинятковий `command_current`. Префікс — лише рядковому номеру.
 */
function assignBody(): string {
  return [
    "DECLARE",
    "  v_row jsonb := to_jsonb(NEW);",
    "  v_numeric boolean := TG_ARGV[1] = 'Number';",
    "  v_length integer := TG_ARGV[2]::integer;",
    "  v_number text := v_row ->> TG_ARGV[5];",
    "  v_prefix text := '';",
    "  v_setting text;",
    "  v_object text;",
    "  v_root uuid;",
    "  v_scope uuid;",
    "  v_period date;",
    "  v_n bigint;",
    "BEGIN",
    configCheck(),
    "  IF v_number IS NOT NULL AND (v_numeric OR v_number <> '') THEN",
    "    RETURN NEW;",
    "  END IF;",
    "  IF NOT v_numeric AND TG_ARGV[9] <> '' THEN",
    `    v_setting := pg_catalog.current_setting(${sqlLiteral(NUMBER_PREFIX_SETTING)}, true);`,
    "    IF v_setting IS NOT NULL AND v_setting <> '' THEN",
    `      SELECT c.object, c.root INTO v_object, v_root FROM ${relation(COMMAND_FUNCTIONS.current)}() AS c;`,
    // Префікс діє лише на кореневий рядок фази: контекст називає об'єкт і
    // корінь, інший рядок тієї самої фази префікса не дістає.
    "      IF v_object = TG_ARGV[9] AND v_root = (v_row ->> TG_ARGV[8])::uuid THEN",
    "        IF v_setting ~ '[0-9]$' THEN",
    `          RAISE EXCEPTION USING ERRCODE = '${RAISE_CODE}', MESSAGE = '${NUMBERING_ERRORS.prefix.message}';`,
    "        END IF;",
    "        v_prefix := v_setting;",
    "      END IF;",
    "    END IF;",
    "  END IF;",
    "  IF TG_ARGV[7] <> '' THEN",
    "    v_scope := (v_row ->> TG_ARGV[7])::uuid;",
    "  END IF;",
    "  IF TG_ARGV[3] <> '' THEN",
    `    v_period := ${periodExpression("v_row")};`,
    "  END IF;",
    `  INSERT INTO ${COUNTERS_TABLE} AS c (numerator, scope, period, prefix, last_value)`,
    "  VALUES (TG_ARGV[0]::uuid, v_scope, v_period, v_prefix, 1)",
    `  ON CONFLICT (${COUNTER_KEY}) DO UPDATE SET last_value = c.last_value + 1`,
    "  RETURNING c.last_value INTO v_n;",
    // `lpad` мовчки обрізає: переповнення перевіряється до нього.
    "  IF pg_catalog.char_length(v_n::text) > v_length - pg_catalog.char_length(v_prefix) THEN",
    `    RAISE EXCEPTION USING ERRCODE = '${RAISE_CODE}', MESSAGE = '${NUMBERING_ERRORS.overflow.message}', SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME, COLUMN = TG_ARGV[5];`,
    "  END IF;",
    "  IF v_numeric THEN",
    "    v_number := v_n::text;",
    "  ELSE",
    "    v_number := v_prefix || pg_catalog.lpad(v_n::text, v_length - pg_catalog.char_length(v_prefix), '0');",
    "  END IF;",
    "  NEW := jsonb_populate_record(NEW, jsonb_build_object(TG_ARGV[5], v_number));",
    "  RETURN NEW;",
    "END",
  ].join("\n")
}

/**
 * Тіло реєстру (`AFTER INSERT OR UPDATE OR DELETE` і `AFTER TRUNCATE`): рядок
 * реєстру йде за рядком шапки. Унікальність — самим індексом `numbers_unique`:
 * `ON CONFLICT DO NOTHING` не вставляє рядка, а `RAISE` називає лише реквізит
 * і таблицю, без значення номера (воно потрапило б у журнал).
 */
function registryBody(): string {
  return [
    "DECLARE",
    "  v_row jsonb;",
    "  v_numeric boolean := TG_ARGV[2] = 'Number';",
    "  v_unique boolean := TG_ARGV[9]::boolean;",
    "  v_number text;",
    "  v_scope uuid;",
    "  v_period date;",
    "  v_rows integer;",
    "  v_match text[];",
    "BEGIN",
    "  IF TG_OP = 'TRUNCATE' THEN",
    `    DELETE FROM ${NUMBERS_TABLE} WHERE object = TG_ARGV[0]::uuid;`,
    "    RETURN NULL;",
    "  END IF;",
    // Колонки перевіряються за рядком, який тригер читає: старим при
    // видаленні, новим в іншому разі
    "  v_row := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;",
    configCheck(),
    // Зміна номера, періоду чи скоупу звільняє старий номер: старий рядок
    // реєстру йде до вставки нового.
    "  IF TG_OP IN ('UPDATE', 'DELETE') THEN",
    `    DELETE FROM ${NUMBERS_TABLE} WHERE object = TG_ARGV[0]::uuid AND row_id = (to_jsonb(OLD) ->> TG_ARGV[8])::uuid;`,
    "  END IF;",
    "  IF TG_OP = 'DELETE' THEN",
    "    RETURN NULL;",
    "  END IF;",
    "  v_number := v_row ->> TG_ARGV[5];",
    "  IF v_number IS NULL OR (NOT v_numeric AND v_number = '') THEN",
    "    RETURN NULL;",
    "  END IF;",
    "  IF TG_ARGV[7] <> '' THEN",
    "    v_scope := (v_row ->> TG_ARGV[7])::uuid;",
    "  END IF;",
    "  IF TG_ARGV[3] <> '' THEN",
    `    v_period := ${periodExpression("v_row")};`,
    "  END IF;",
    `  INSERT INTO ${NUMBERS_TABLE} (${REGISTRY_COLUMNS.join(", ")})`,
    "  VALUES (TG_ARGV[0]::uuid, (v_row ->> TG_ARGV[8])::uuid, TG_ARGV[1]::uuid, v_scope, v_period, v_number, v_unique)",
    "  ON CONFLICT DO NOTHING;",
    "  GET DIAGNOSTICS v_rows = ROW_COUNT;",
    "  IF v_rows = 0 AND v_unique THEN",
    "    RAISE EXCEPTION USING ERRCODE = 'unique_violation', MESSAGE = 'duplicate key value violates unique constraint \"' || TG_ARGV[10] || '\"', CONSTRAINT = TG_ARGV[10], SCHEMA = TG_TABLE_SCHEMA, TABLE = TG_TABLE_NAME;",
    "  END IF;",
    // Записаний вручну номер, більший за лічильник свого префікса й періоду,
    // просуває лічильник; без кінцевих цифр чи понад `bigint` — не просуває.
    `  v_match := regexp_match(v_number, ${patternExpression("v_numeric")});`,
    `  IF v_match IS NOT NULL AND v_match[2]::numeric <= ${COUNTER_MAX} THEN`,
    `    INSERT INTO ${COUNTERS_TABLE} AS c (numerator, scope, period, prefix, last_value)`,
    "    VALUES (TG_ARGV[1]::uuid, v_scope, v_period, v_match[1], v_match[2]::bigint)",
    `    ON CONFLICT (${COUNTER_KEY}) DO UPDATE SET last_value = GREATEST(c.last_value, EXCLUDED.last_value);`,
    "  END IF;",
    "  RETURN NULL;",
    "END",
  ].join("\n")
}

/**
 * Спільні функції нумерації з грантами: текст не залежить від моделі, тож його
 * рендерить одне місце — і генератор, і еталон зворотної генерації.
 * `SECURITY DEFINER` з порожнім `search_path`, `EXECUTE` — нікому: тригер
 * спрацьовує без права виконання, а роль команд не має ні прямого виклику, ні
 * права створити такий тригер (він вимагає `EXECUTE`). `requires` — ребро до
 * `command_current`, коли функції прав є в проєкті.
 */
export function renderNumberingFunctions(
  provider: DatabaseProvider,
  parse: SqlParser,
  withContext = false
): RenderedUnit[] {
  const requires = withContext
    ? [
        {
          type: "unit" as const,
          identity: functionIdentity(
            COMMAND_FUNCTIONS.current.schema,
            COMMAND_FUNCTIONS.current.name,
            []
          ),
        },
      ]
    : undefined
  const unit = (sql: string, edge = false): RenderedUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
    generator: "numbering",
    ...(edge && requires !== undefined ? { requires } : {}),
  })
  return [
    unit(definerTrigger(NUMBER_ASSIGN_FUNCTION, assignBody()), true),
    ...executeGrants(`${relation(NUMBER_ASSIGN_FUNCTION)}()`, [], provider).map(
      (sql) => unit(sql)
    ),
    unit(definerTrigger(NUMBER_REGISTRY_FUNCTION, registryBody())),
    ...executeGrants(
      `${relation(NUMBER_REGISTRY_FUNCTION)}()`,
      [],
      provider
    ).map((sql) => unit(sql)),
    // Перезасів не залежить від моделі: реєстр містить усе, що йому треба
    unit(
      definerFunction(
        NUMBER_RESEED_FUNCTION,
        reseedSignature,
        "integer",
        reseedBody()
      )
    ),
    ...executeGrants(
      `${relation(NUMBER_RESEED_FUNCTION)}(uuid, uuid)`,
      [],
      provider
    ).map((sql) => unit(sql)),
  ]
}

/**
 * Функції обслуговування нумерації (нумерація §5.2). `SECURITY DEFINER` з
 * порожнім `search_path`, `EXECUTE` — нікому: кличе лише власник. Перезасів
 * бере лише реєстр, тож фіксований; перевірка й перебудова читають таблиці
 * об'єктів, тож це гілка на кожен об'єкт зі статичним SQL (без динамічного).
 */
export const NUMBER_RESEED_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "number_counter_reseed",
}
export const NUMBERS_VERIFY_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "numbers_verify",
}
export const NUMBERS_REBUILD_FUNCTION: QualifiedName = {
  schema: PLATFORM_SCHEMA,
  name: "numbers_rebuild",
}

const reseedSignature = "p_numerator uuid, p_scope uuid DEFAULT NULL"

/** Відмова обслуговування: невідомий об'єкт чи нумератор — не тиша. */
const refuseConfig = (indent: string): string =>
  `${indent}RAISE EXCEPTION USING ERRCODE = '${RAISE_CODE}', MESSAGE = '${CONFIG_MESSAGE}';`

/**
 * Функція обслуговування від власника. `row_security = off` — для тих, що
 * читають таблиці об'єктів: політика власника дала б гучну помилку, а не
 * мовчки відфільтровані рядки, які перебудова втратила б із реєстру.
 */
function definerFunction(
  fn: QualifiedName,
  parameters: string,
  returns: string,
  body: string,
  options: { rowSecurity?: "off" } = {}
): string {
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${relation(fn)}(${parameters})\n` +
    `RETURNS ${returns}\n` +
    `LANGUAGE plpgsql VOLATILE SECURITY DEFINER\n` +
    `SET search_path = ''\n` +
    (options.rowSecurity === "off" ? `SET row_security = off\n` : "") +
    `AS ${tag}\n${body}\n${tag};`
  )
}

/**
 * Перезасів лічильника ключа (нумератор, скоуп): лічильник дорівнює реєстру,
 * тож після виправлення номера він може й зменшитись. `p_scope = NULL` — ключ
 * без скоупу. Замок `SHARE ROW EXCLUSIVE` береться до обчислення: записи в
 * польоті комітяться й видні наступному оператору (`READ COMMITTED`), нові
 * стають у чергу, інакше присвоєння із застарілого максимуму відкотило б
 * лічильник під виданий номер. Невідомий нумератор (ні лічильника, ні
 * реєстру) — відмова. Ключі без жодного номера в реєстрі лишаються як є.
 */
function reseedBody(): string {
  return [
    "DECLARE",
    "  v_rows integer;",
    "BEGIN",
    `  LOCK TABLE ${COUNTERS_TABLE} IN SHARE ROW EXCLUSIVE MODE;`,
    `  IF NOT EXISTS (SELECT 1 FROM ${COUNTERS_TABLE} AS c WHERE c.numerator = p_numerator)`,
    `    AND NOT EXISTS (SELECT 1 FROM ${NUMBERS_TABLE} AS n WHERE n.numerator = p_numerator) THEN`,
    refuseConfig("    "),
    "  END IF;",
    `  ${seedStatement(seedSelect(sqlLiteral(NUMBER_PATTERNS.String), "n.numerator = p_numerator AND n.scope IS NOT DISTINCT FROM p_scope"), "assign")};`,
    "  GET DIAGNOSTICS v_rows = ROW_COUNT;",
    "  RETURN v_rows;",
    "END",
  ].join("\n")
}

/** Джерело реєстру для таблиці об'єкта з нумерацією. */
export function registrySourceOf(
  entry: NumberingTable,
  timezone: string
): RegistrySource {
  const { contract, columns, table } = entry
  return {
    table: relation(table),
    objectId: contract.objectId,
    numeratorId: contract.numeratorId,
    numeric: contract.type === "Number",
    unique: contract.unique,
    unit: PERIOD_UNITS[contract.periodicity],
    timezone,
    columns,
  }
}

const REGISTRY_LIST = REGISTRY_COLUMNS.join(", ")

/**
 * Перебудова реєстру об'єкта: рядки об'єкта видаляються й вибираються з
 * таблиці знову (вибірка Р-К1-8). Замки: `SHARE` на таблиці об'єкта (записи
 * шапки стають у чергу, поки реєстр не збігся) і `SHARE ROW EXCLUSIVE` на
 * реєстрі (записи інших таблиць нумератора не вставлять номер, який ця
 * вибірка ще побачить). Спершу таблиця, потім реєстр: так само, як пише
 * тригер. Дублікат валить виклик індексом `numbers_unique`.
 */
function rebuildBody(sources: readonly RegistrySource[]): string {
  const branches = sources.map((source, i) =>
    [
      `  ${i === 0 ? "IF" : "ELSIF"} p_object = ${sqlLiteral(source.objectId)}::uuid THEN`,
      `    LOCK TABLE ${source.table} IN SHARE MODE;`,
      `    LOCK TABLE ${NUMBERS_TABLE} IN SHARE ROW EXCLUSIVE MODE;`,
      `    DELETE FROM ${NUMBERS_TABLE} AS n WHERE n.object = p_object;`,
      `    INSERT INTO ${NUMBERS_TABLE} (${REGISTRY_LIST}) ${registrySelect(source)};`,
    ].join("\n")
  )
  return [
    "DECLARE",
    "  v_rows integer;",
    "BEGIN",
    ...branches,
    "  ELSE",
    refuseConfig("    "),
    "  END IF;",
    "  GET DIAGNOSTICS v_rows = ROW_COUNT;",
    "  RETURN v_rows;",
    "END",
  ].join("\n")
}

/**
 * Розбіжності реєстру з таблицями: рядок шапки без запису (`missing`), запис
 * без рядка (`orphan`, зокрема об'єкта, якого вже немає в моделі) і запис з
 * іншим нумератором, скоупом, періодом, номером чи `unique` (`mismatch`).
 * Порівняння — та сама вибірка, що в перебудові. Без `p_object` — усі об'єкти.
 */
function verifyBody(sources: readonly RegistrySource[]): string {
  const known = sources.map((s) => `${sqlLiteral(s.objectId)}::uuid`)
  const branches = sources.map((source) =>
    [
      `  IF p_object IS NULL OR p_object = ${sqlLiteral(source.objectId)}::uuid THEN`,
      "    RETURN QUERY",
      "    SELECT COALESCE(e.object, r.object), COALESCE(e.row_id, r.row_id),",
      "      CASE WHEN r.row_id IS NULL THEN 'missing' WHEN e.row_id IS NULL THEN 'orphan' ELSE 'mismatch' END",
      `    FROM (${registrySelect(source)}) AS e (${REGISTRY_LIST})`,
      `    FULL JOIN (SELECT * FROM ${NUMBERS_TABLE} AS n WHERE n.object = ${sqlLiteral(source.objectId)}::uuid) AS r ON r.row_id = e.row_id`,
      "    WHERE r.row_id IS NULL OR e.row_id IS NULL",
      "      OR (e.numerator, e.scope, e.period, e.number, e.uniq)",
      "        IS DISTINCT FROM (r.numerator, r.scope, r.period, r.number, r.uniq);",
      "  END IF;",
    ].join("\n")
  )
  return [
    "BEGIN",
    `  IF p_object IS NOT NULL AND p_object <> ALL (ARRAY[${known.join(", ")}]) THEN`,
    refuseConfig("    "),
    "  END IF;",
    ...branches,
    "  IF p_object IS NULL THEN",
    "    RETURN QUERY",
    "    SELECT r.object, r.row_id, 'orphan'",
    `    FROM ${NUMBERS_TABLE} AS r WHERE r.object <> ALL (ARRAY[${known.join(", ")}]);`,
    "  END IF;",
    "END",
  ].join("\n")
}

/**
 * Функції перевірки й перебудови реєстру з гілкою на кожен об'єкт з
 * нумерацією (нумерація §5.2). Залежать від моделі, тож не входять до шару
 * без моделі; живуть у схемі `simetra`.
 */
export function renderNumberingMaintenance(
  sources: readonly RegistrySource[],
  provider: DatabaseProvider,
  parse: SqlParser
): RenderedUnit[] {
  if (sources.length === 0) return []
  const unit = (sql: string): RenderedUnit => ({
    ...generatedUnit(sql, PLATFORM_SCHEMA, parse),
    generator: "numbering",
  })
  const withGrants = (fn: QualifiedName, signature: string, sql: string) => [
    unit(sql),
    ...executeGrants(`${relation(fn)}(${signature})`, [], provider).map(unit),
  ]
  return [
    ...withGrants(
      NUMBERS_VERIFY_FUNCTION,
      "uuid",
      definerFunction(
        NUMBERS_VERIFY_FUNCTION,
        "p_object uuid DEFAULT NULL",
        "TABLE (object uuid, row_id uuid, problem text)",
        verifyBody(sources),
        { rowSecurity: "off" }
      )
    ),
    ...withGrants(
      NUMBERS_REBUILD_FUNCTION,
      "uuid",
      definerFunction(
        NUMBERS_REBUILD_FUNCTION,
        "p_object uuid",
        "integer",
        rebuildBody(sources),
        { rowSecurity: "off" }
      )
    ),
  ]
}

export type NumberingTriggerKind = "assign" | "registry" | "update" | "truncate"

/** Кількість аргументів тригера за видом: форма, за якою його впізнають. */
const ARG_COUNT: Record<NumberingTriggerKind, number> = {
  assign: ASSIGN_ARGS.length,
  registry: REGISTRY_ARGS.length,
  update: REGISTRY_ARGS.length,
  truncate: REGISTRY_ARGS.length,
}

/**
 * Тригер нумерації за видом, ім'ям і аргументами. `AFTER UPDATE` має умову
 * зміни: номер, дата (лише при періодичності) чи носій скоупу різні в `OLD` і
 * `NEW`; `IS DISTINCT FROM`, щоб перехід `NULL` → номер теж спрацьовував, без
 * переліку колонок у `UPDATE OF` (зміну обробником підписки той пропустив би).
 * Умова не дає динамічному доступу до рядка спрацювати на кожен запис.
 */
export function renderNumberingTrigger(
  table: QualifiedName,
  kind: NumberingTriggerKind,
  name: string,
  args: readonly string[],
  parse: SqlParser,
  types: ReadonlyMap<string, string> = new Map()
): RenderedUnit {
  const watched = [args[5], args[6], args[7]].filter(
    (c): c is string => c !== undefined && c !== ""
  )
  const fn =
    kind === "assign" ? NUMBER_ASSIGN_FUNCTION : NUMBER_REGISTRY_FUNCTION
  // Колонка `varchar` у `pg_get_triggerdef` стоїть із `::text`; тригер
  // пишеться так само, щоб форма генератора й форма каталогу збігалися.
  const side = (row: string, c: string) =>
    types.get(c)?.startsWith("character varying") === true
      ? `(${row}.${q(c)})::text`
      : `${row}.${q(c)}`
  const when = watched
    .map((c) => `${side("OLD", c)} IS DISTINCT FROM ${side("NEW", c)}`)
    .join(" OR ")
  const event = {
    assign: "BEFORE INSERT OR UPDATE",
    registry: "AFTER INSERT OR DELETE",
    update: `AFTER UPDATE`,
    truncate: "AFTER TRUNCATE",
  }[kind]
  const scope = kind === "truncate" ? "STATEMENT" : "ROW"
  // Призначення спрацьовує лише на порожній номер: `UPDATE` іншої колонки не
  // серіалізує рядок. Форма — як у `pg_get_triggerdef` (`''::text`, `varchar` із
  // `::text`), щоб тригер каталогу впізнавався за деревом.
  const numberColumn = args[5] ?? ""
  const emptyString = `${side("NEW", numberColumn)} = ''::text`
  const assignWhen =
    args[1] === "Number"
      ? `NEW.${q(numberColumn)} IS NULL`
      : `NEW.${q(numberColumn)} IS NULL OR ${emptyString}`
  const condition =
    kind === "update"
      ? ` WHEN (${when})`
      : kind === "assign"
        ? ` WHEN (${assignWhen})`
        : ""
  return {
    ...generatedUnit(
      `CREATE TRIGGER ${q(name)} ${event} ON ${relation(table)} FOR EACH ${scope}${condition} EXECUTE FUNCTION ${relation(fn)}(${args.map(sqlLiteral).join(", ")});`,
      table.schema,
      parse
    ),
    generator: "numbering",
  }
}

/**
 * Чи аргументи тригера живої бази мають форму платформи для цієї таблиці:
 * потрібна кількість, типи з переліку, колонки (номера, ключа, а також дати й
 * скоупу, коли вони названі) є в таблиці. Така форма впізнається без моделі.
 */
export function numberingArgsFit(
  kind: NumberingTriggerKind,
  args: readonly string[],
  columns: readonly string[]
): boolean {
  if (args.length !== ARG_COUNT[kind]) return false
  const type = kind === "assign" ? args[1] : args[2]
  const unit = args[3]
  if (type !== "String" && type !== "Number") return false
  if (!Object.values(PERIOD_UNITS).includes(unit ?? "?")) return false
  const named = [args[5], args[8]].every(
    (c) => c !== "" && columns.includes(c!)
  )
  const optional = [args[6], args[7]].every(
    (c) => c === "" || columns.includes(c!)
  )
  return named && optional
}

/**
 * Аргументи тригера з тексту `CREATE TRIGGER` живої бази: рядкові літерали
 * після `EXECUTE FUNCTION`; інша форма аргументів — `undefined`.
 */
export function triggerArgs(
  sql: string,
  parse: SqlParser
): string[] | undefined {
  const parsed = parse(sql)
  if (!parsed.ok || parsed.statements.length !== 1) return undefined
  const node = (
    parsed.statements[0]!.stmt as {
      CreateTrigStmt?: { args?: { String?: { sval?: string } }[] }
    }
  ).CreateTrigStmt
  const args = node?.args ?? []
  const values = args.map((a) => a.String?.sval)
  return values.every((v): v is string => v !== undefined) ? values : undefined
}

/** Вид тригера нумерації за його ім'ям у реєстрі `numberingNames`. */
export function numberingKindOf(
  table: QualifiedName,
  trigger: string
): NumberingTriggerKind | undefined {
  const names = numberingNames(table)
  return (
    [
      [names.assign, "assign"],
      [names.registry, "registry"],
      [names.registryUpdate, "update"],
      [names.registryTruncate, "truncate"],
    ] as const
  ).find(([name]) => name === trigger)?.[1]
}

/**
 * Одиниці сім'ї `numbering` (нумерація §5.3): спільні функції, коли в проєкті
 * є нумерація, і тригери на основну таблицю кожного об'єкта з нею. Тригер є
 * для будь-якого автора запису й у режимі імпорту: нумерація — інваріант бази.
 * Призначення є лише за `autonumber`.
 */
export function buildNumberingUnits(
  input: {
    physical: PhysicalSnapshot
    contracts: readonly NumberingContract[]
    objects: readonly Pick<ParsedObject, "id" | "kind" | "data">[]
    /** Мітки кореня префікса за id об'єкта: ті самі, що T3 ставить у контекст. */
    kindLabels: ReadonlyMap<string, string>
    /** Функції прав (а з ними `command_current`) є в проєкті. */
    rightsFunctions: boolean
    timezone: string
  },
  provider: DatabaseProvider,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const entries = numberedTables(input.physical, input.contracts, input.objects)
  if (entries.length === 0) return []
  const units: SqlUnit[] = [
    ...renderNumberingFunctions(provider, parse, input.rightsFunctions),
    ...renderNumberingMaintenance(
      entries.map((entry) => registrySourceOf(entry, input.timezone)),
      provider,
      parse
    ),
  ].map((u) => ({ ...u, module }))
  for (const entry of entries) {
    const { table, contract } = entry
    const names = numberingNames(table)
    const label = input.rightsFunctions
      ? input.kindLabels.get(contract.objectId)
      : undefined
    const owned = (unit: RenderedUnit): SqlUnit => ({
      ...unit,
      ownerObjectId: table.origin.objectId,
      module,
    })
    const registry = registryArgs(entry, input.timezone)
    const types = new Map(table.columns.map((c) => [c.name, c.type]))
    if (contract.autonumber)
      units.push(
        owned(
          renderNumberingTrigger(
            table,
            "assign",
            names.assign,
            assignArgs(entry, label, input.timezone),
            parse,
            types
          )
        )
      )
    units.push(
      owned(
        renderNumberingTrigger(
          table,
          "registry",
          names.registry,
          registry,
          parse,
          types
        )
      ),
      owned(
        renderNumberingTrigger(
          table,
          "update",
          names.registryUpdate,
          registry,
          parse,
          types
        )
      ),
      owned(
        renderNumberingTrigger(
          table,
          "truncate",
          names.registryTruncate,
          registry,
          parse,
          types
        )
      )
    )
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}
