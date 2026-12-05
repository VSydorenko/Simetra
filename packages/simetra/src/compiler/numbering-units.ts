import {
  KIND_REGISTRY,
  NUMBERING_ERRORS,
  NUMBER_PREFIX_SETTING,
  keyColumn,
  makeObjectName,
  quoteIdent,
  type DatabaseProvider,
  type ObjectTable,
  type PhysicalColumn,
  type PhysicalSnapshot,
} from "simetra/model"
import { platformBeforeTriggerName } from "./before-trigger-names"
import type { NumberingContract, QualifiedName } from "./contracts"
import { compareStrings } from "./diagnostics"
import {
  COUNTERS_TABLE,
  COUNTER_KEY,
  NUMBERS_TABLE,
  REGISTRY_COLUMNS,
  counterFits,
  numberIsEmpty,
  numberMatch,
  numberText,
  periodExpression,
  registryValues,
} from "./numbering-sql"
import { COMMAND_FUNCTIONS } from "./rights/command-units"
import { definerTrigger } from "./rights/definer"
import { generatedTableFunctionName } from "./rights/generated-names"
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
 * Імена сім'ї тригерів `numbering` на основній таблиці (нумерація §5.3).
 * Призначення — `BEFORE`-тригер групи платформи між станом мови й штампом
 * (відмовлений запис не бере версії), його функція носить ім'я тригера, як у
 * стану мови. Реєстр — `AFTER`-тригери `INSERT OR DELETE`, `UPDATE` з умовою
 * зміни й `TRUNCATE` з однією функцією таблиці.
 */
export function numberingNames(table: QualifiedName): {
  assign: string
  assignFn: QualifiedName
  registry: string
  registryUpdate: string
  registryTruncate: string
  registryFn: QualifiedName
} {
  const assign = platformBeforeTriggerName(table.name, ASSIGN_LABEL)
  return {
    assign,
    assignFn: { schema: table.schema, name: assign },
    registry: makeObjectName(table.name, undefined, REGISTRY_LABEL),
    registryUpdate: makeObjectName(table.name, undefined, UPDATE_LABEL),
    registryTruncate: makeObjectName(table.name, undefined, TRUNCATE_LABEL),
    registryFn: {
      schema: table.schema,
      name: generatedTableFunctionName(table.name, REGISTRY_LABEL),
    },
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

/** Відмова нумерації кодом `22023` з назвою об'єкта й колонки (без значення). */
function overflow(entry: NumberingTable): string {
  const E = NUMBERING_ERRORS
  const { table, columns } = entry
  return `RAISE EXCEPTION USING ERRCODE = '${E.errcode}', MESSAGE = '${E.overflow.message}', SCHEMA = ${sqlLiteral(table.schema)}, TABLE = ${sqlLiteral(table.name)}, COLUMN = ${sqlLiteral(columns.number)};`
}

/**
 * Тіло призначення (`BEFORE INSERT OR UPDATE`): порожній номер за
 * `autonumber` дістає наступний з лічильника ключа (нумератор, скоуп, період,
 * префікс). Рядок лічильника замкнений до `COMMIT`, тож паралельні записи
 * того самого ключа йдуть по черзі.
 *
 * Префікс читається лише з налаштування `simetra.number_prefix`, і лише коли
 * воно непорожнє, питається контекст команди: імпорт і мігратор пишуть без
 * контексту, а строгий `command_root` відмовив би. Тож тригер кличе безвинятковий
 * `command_current` і не кличе `command_root`. Без функцій прав команд немає
 * (Р-К1-7), і префікс завжди порожній.
 */
function assignBody(
  entry: NumberingTable,
  prefixLabel: string | undefined,
  timezone: string
): string {
  const { contract, columns } = entry
  const row = (column: string) => `NEW.${q(column)}`
  const numeric = contract.type === "Number"
  const useContext = !numeric && prefixLabel !== undefined
  const E = NUMBERING_ERRORS
  const declare = [
    "  v_prefix text := '';",
    "  v_n bigint;",
    "  v_period date;",
    ...(useContext
      ? ["  v_setting text;", "  v_object text;", "  v_root uuid;"]
      : []),
    ...(columns.scope === undefined ? [] : ["  v_scope uuid;"]),
    ...(columns.date === undefined ? [] : ["  v_at timestamp with time zone;"]),
  ]
  const lines = [
    "DECLARE",
    ...declare,
    "BEGIN",
    `  IF NOT ${numberIsEmpty(row(columns.number), contract.type)} THEN`,
    "    RETURN NEW;",
    "  END IF;",
    ...(useContext
      ? [
          `  v_setting := pg_catalog.current_setting(${sqlLiteral(NUMBER_PREFIX_SETTING)}, true);`,
          "  IF v_setting IS NOT NULL AND v_setting <> '' THEN",
          `    SELECT c.object, c.root INTO v_object, v_root FROM ${relation(COMMAND_FUNCTIONS.current)}() AS c;`,
          // Префікс діє лише на кореневий рядок фази: контекст називає об'єкт і
          // корінь, інший рядок тієї самої фази префікса не дістає.
          `    IF v_object = ${sqlLiteral(prefixLabel)} AND v_root = ${row(columns.id)} THEN`,
          "      IF v_setting ~ '[0-9]$' THEN",
          `        RAISE EXCEPTION USING ERRCODE = '${E.errcode}', MESSAGE = '${E.prefix.message}';`,
          "      END IF;",
          "      v_prefix := v_setting;",
          "    END IF;",
          "  END IF;",
        ]
      : []),
    ...(columns.scope === undefined
      ? []
      : [`  v_scope := ${row(columns.scope)};`]),
    ...(columns.date === undefined ? [] : [`  v_at := ${row(columns.date)};`]),
    `  v_period := ${periodExpression("v_at", contract.periodicity, timezone)};`,
    `  INSERT INTO ${COUNTERS_TABLE} AS c (numerator, scope, period, prefix, last_value)`,
    `  VALUES (${sqlLiteral(contract.numeratorId)}::uuid, ${columns.scope === undefined ? "NULL::uuid" : "v_scope"}, v_period, v_prefix, 1)`,
    `  ON CONFLICT (${COUNTER_KEY}) DO UPDATE SET last_value = c.last_value + 1`,
    "  RETURNING c.last_value INTO v_n;",
    // `lpad` мовчки обрізає: переповнення перевіряється до нього.
    ...(numeric
      ? [
          `  IF pg_catalog.char_length(v_n::text) > ${contract.length} THEN`,
          `    ${overflow(entry)}`,
          "  END IF;",
          `  ${row(columns.number)} := v_n;`,
        ]
      : [
          `  IF pg_catalog.char_length(v_n::text) > ${contract.length} - pg_catalog.char_length(v_prefix) THEN`,
          `    ${overflow(entry)}`,
          "  END IF;",
          `  ${row(columns.number)} := v_prefix || pg_catalog.lpad(v_n::text, ${contract.length} - pg_catalog.char_length(v_prefix), '0');`,
        ]),
    "  RETURN NEW;",
    "END",
  ]
  return lines.join("\n")
}

/**
 * Тіло реєстру (`AFTER INSERT OR UPDATE OR DELETE` і `AFTER TRUNCATE`): рядок
 * реєстру йде за рядком шапки. Унікальність — самим індексом `numbers_unique`:
 * `ON CONFLICT DO NOTHING` не вставляє рядка, а `RAISE` називає лише реквізит
 * і таблицю, без значення номера (воно потрапило б у журнал).
 */
function registryBody(entry: NumberingTable, timezone: string): string {
  const { contract, columns, table } = entry
  const NEW = (column: string) => `NEW.${q(column)}`
  const number = NEW(columns.number)
  const object = sqlLiteral(contract.objectId)
  const scope = columns.scope === undefined ? "NULL::uuid" : "v_scope"
  const values = registryValues(contract, {
    rowId: NEW(columns.id),
    scope,
    period: "v_period",
    number: numberText(number, contract.type),
  })
  return [
    "DECLARE",
    "  v_rows integer;",
    "  v_match text[];",
    "  v_period date;",
    ...(columns.scope === undefined ? [] : ["  v_scope uuid;"]),
    ...(columns.date === undefined ? [] : ["  v_at timestamp with time zone;"]),
    "BEGIN",
    "  IF TG_OP = 'TRUNCATE' THEN",
    `    DELETE FROM ${NUMBERS_TABLE} WHERE object = ${object}::uuid;`,
    "    RETURN NULL;",
    "  END IF;",
    // Зміна номера, періоду чи скоупу звільняє старий номер: старий рядок
    // реєстру йде до вставки нового.
    "  IF TG_OP IN ('UPDATE', 'DELETE') THEN",
    `    DELETE FROM ${NUMBERS_TABLE} WHERE object = ${object}::uuid AND row_id = OLD.${q(columns.id)};`,
    "  END IF;",
    "  IF TG_OP = 'DELETE' THEN",
    "    RETURN NULL;",
    "  END IF;",
    `  IF ${numberIsEmpty(number, contract.type)} THEN`,
    "    RETURN NULL;",
    "  END IF;",
    ...(columns.scope === undefined
      ? []
      : [`  v_scope := ${NEW(columns.scope)};`]),
    ...(columns.date === undefined ? [] : [`  v_at := ${NEW(columns.date)};`]),
    `  v_period := ${periodExpression("v_at", contract.periodicity, timezone)};`,
    `  INSERT INTO ${NUMBERS_TABLE} (${REGISTRY_COLUMNS.join(", ")})`,
    `  VALUES (${values.join(", ")})`,
    "  ON CONFLICT DO NOTHING;",
    ...(contract.unique
      ? [
          "  GET DIAGNOSTICS v_rows = ROW_COUNT;",
          "  IF v_rows = 0 THEN",
          `    RAISE EXCEPTION USING ERRCODE = 'unique_violation', MESSAGE = ${sqlLiteral(`duplicate key value violates unique constraint "${contract.uniqueName}"`)}, CONSTRAINT = ${sqlLiteral(contract.uniqueName)}, SCHEMA = ${sqlLiteral(table.schema)}, TABLE = ${sqlLiteral(table.name)};`,
          "  END IF;",
        ]
      : []),
    // Записаний вручну номер, більший за лічильник свого префікса й періоду,
    // просуває лічильник; без кінцевих цифр чи понад `bigint` — не просуває.
    `  v_match := ${numberMatch(numberText(number, contract.type), contract.type)};`,
    `  IF v_match IS NOT NULL AND ${counterFits("v_match")} THEN`,
    `    INSERT INTO ${COUNTERS_TABLE} AS c (numerator, scope, period, prefix, last_value)`,
    `    VALUES (${sqlLiteral(contract.numeratorId)}::uuid, ${scope}, v_period, v_match[1], v_match[2]::bigint)`,
    `    ON CONFLICT (${COUNTER_KEY}) DO UPDATE SET last_value = GREATEST(c.last_value, EXCLUDED.last_value);`,
    "  END IF;",
    "  RETURN NULL;",
    "END",
  ].join("\n")
}

/**
 * Умова `AFTER UPDATE`: номер, дата (лише при періодичності) чи носій скоупу
 * різні в `OLD` і `NEW`. `IS DISTINCT FROM`, щоб перехід `NULL` → номер теж
 * спрацьовував; без переліку колонок у `UPDATE OF` — зміну номера обробником
 * підписки такий тригер пропустив би.
 */
function updateCondition({ columns }: NumberingTable): string {
  return [columns.number, columns.date, columns.scope]
    .flatMap((column) => (column === undefined ? [] : [column]))
    .map((column) => `OLD.${q(column)} IS DISTINCT FROM NEW.${q(column)}`)
    .join(" OR ")
}

/**
 * Одиниці сім'ї `numbering` для кожного об'єкта з нумерацією (нумерація §5.3):
 * функції `SECURITY DEFINER` з порожнім `search_path` і тригери. Тригер є для
 * будь-якого автора запису й у режимі імпорту: нумерація — інваріант бази.
 * `EXECUTE` не видається нікому — тригер спрацьовує без права виконання.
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
  const units: SqlUnit[] = []
  const current = functionIdentity(
    COMMAND_FUNCTIONS.current.schema,
    COMMAND_FUNCTIONS.current.name,
    []
  )
  for (const entry of numberedTables(
    input.physical,
    input.contracts,
    input.objects
  )) {
    const { table, contract } = entry
    const names = numberingNames(table)
    const label = input.rightsFunctions
      ? input.kindLabels.get(contract.objectId)
      : undefined
    const unit = (sql: string, requires = false): SqlUnit => ({
      ...generatedUnit(sql, table.schema, parse),
      ownerObjectId: table.origin.objectId,
      module,
      generator: "numbering",
      ...(requires
        ? { requires: [{ type: "unit" as const, identity: current }] }
        : {}),
    })
    const execute = (fn: QualifiedName) => `EXECUTE FUNCTION ${relation(fn)}();`
    const grants = (fn: QualifiedName) =>
      executeGrants(`${relation(fn)}()`, [], provider).map((sql) => unit(sql))
    if (contract.autonumber) {
      units.push(
        unit(
          definerTrigger(
            names.assignFn,
            assignBody(entry, label, input.timezone)
          ),
          label !== undefined && contract.type === "String"
        ),
        ...grants(names.assignFn),
        unit(
          `CREATE TRIGGER ${q(names.assign)} BEFORE INSERT OR UPDATE ON ${relation(table)} FOR EACH ROW ${execute(names.assignFn)}`
        )
      )
    }
    units.push(
      unit(
        definerTrigger(names.registryFn, registryBody(entry, input.timezone))
      ),
      ...grants(names.registryFn),
      unit(
        `CREATE TRIGGER ${q(names.registry)} AFTER INSERT OR DELETE ON ${relation(table)} FOR EACH ROW ${execute(names.registryFn)}`
      ),
      unit(
        `CREATE TRIGGER ${q(names.registryUpdate)} AFTER UPDATE ON ${relation(table)} FOR EACH ROW WHEN (${updateCondition(entry)}) ${execute(names.registryFn)}`
      ),
      unit(
        `CREATE TRIGGER ${q(names.registryTruncate)} AFTER TRUNCATE ON ${relation(table)} FOR EACH STATEMENT ${execute(names.registryFn)}`
      )
    )
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}
