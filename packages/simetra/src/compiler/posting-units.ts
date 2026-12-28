import {
  BALANCE_CHECK_ISOLATION_ERROR,
  COMMAND_CORE_ERRORS,
  authorColumns,
  quoteIdent,
  recorderColumns,
  singletonColumn,
  periodColumn,
  standardLogicalName,
  type AttributeCase,
  type ObjectTable,
  type PhysicalColumn,
  type PhysicalSnapshot,
  TOUCHED_KEYS_SETTING,
  virtualTableSource,
} from "simetra/model"
import { registerChannelAccess, registerInvalidate } from "./access-units"
import type { CatalogCommandContract } from "./catalog-command/contracts"
import { rightsCheck } from "./catalog-command/rights-check"
import {
  bodyRequires,
  contextGuard,
  noRight,
  notPosted,
  posted,
} from "./catalog-command/units"
import {
  LOCALS,
  ifThen,
  indent,
  local,
  readCommittedOnly,
} from "./plpgsql-text"
import { copyColumns } from "./copy-columns"
import { numberingDateColumnOf } from "./standard-column"
import {
  balanceReadOf,
  mainTableOf,
  qualified,
  rootFamilyKey,
  type AccessContract,
  type QualifiedName,
  type RegisterContract,
  type RightsContract,
  tableRights,
  type TableRightsContract,
} from "./contracts"
import { compareStrings } from "./diagnostics"
import { mechanicsStandardNames } from "./mechanics-units"
import { dollarTag, movementResultColumns } from "./movement-functions"
import {
  postedTables,
  postedTransitionActions,
  postingNames,
  type PostedTable,
} from "./posting-names"
import { balanceCheckName } from "./posting-names"
import { COMMAND_FUNCTIONS } from "./rights/command-units"
import { recordMoment } from "./record-period"
import { definerTrigger } from "./rights/definer"
import type { CreationNode } from "./sql/dependencies"
import { executeGrants } from "./sql/execute-grants"
import { functionIdentity } from "./sql/identity"
import type { SqlParser } from "./sql/parse"
import type { PlpgsqlParser } from "./sql/plpgsql"
import {
  generatedUnit,
  type MovementQueryUnit,
  type SqlUnit,
} from "./sql/units"
import type { ParsedObject } from "./stages/files"
import { kindLabelOf, sqlLiteral } from "./stages/model"
import { SLOT_TARGET, registerSlot } from "./totals-units"

const q = quoteIdent
const relation = (t: { schema: string; name: string }) =>
  `${q(t.schema)}.${q(t.name)}`

const REFUSE = posted

const UPDATED_BY = authorColumns().find((c) => c.logicalName === "updatedBy")!

/**
 * Генератор `posting` (`docs/architecture/posting.md` «Незмінність
 * проведеного»): незмінність проведеного — правило стану в `AFTER … FOR EACH
 * ROW` на шапці й ТЧ документа (`AFTER`: судить остаточний рядок після
 * `BEFORE`-тригерів застосунку) і `BEFORE TRUNCATE` на шапці, ТЧ та кожній
 * таблиці рухів з колонками реєстратора: `TRUNCATE` не запускає рядкових
 * тригерів і обійшов би правило. Функція `SECURITY DEFINER` з `row_security =
 * off`: стан шапки й існування кореня скоупу читаються повз RLS автора запису.
 * `EXECUTE` — нікому: тригер спрацьовує без права виконання. Тіла plpgsql граф
 * не читає, тож таблиці й функція контексту команди — явні ребра `requires`.
 * Правило діє для будь-якого автора запису, тож воно є й у проєкті без функцій
 * прав — там контексту команди немає ніколи, і перехід `posted` завжди відмова.
 */
export function buildPostingUnits(
  physical: PhysicalSnapshot,
  objects: readonly ParsedObject[],
  attributeCase: AttributeCase,
  rightsFunctions: boolean,
  module: string,
  parse: SqlParser
): SqlUnit[] {
  const units: SqlUnit[] = []
  const current: CreationNode = {
    type: "unit",
    identity: functionIdentity(
      COMMAND_FUNCTIONS.current.schema,
      COMMAND_FUNCTIONS.current.name,
      []
    ),
  }
  for (const entry of postedTables(physical, objects)) {
    const { table, role } = entry
    const names = postingNames(table)
    const header =
      role === "section" ? mainTableOf(physical, table.origin.objectId) : table
    const body =
      role === "movements"
        ? `BEGIN\n  ${REFUSE}\n  RETURN NULL;\nEND`
        : stateBody(entry, header!, attributeCase, rightsFunctions, parse)
    const requires: CreationNode[] = []
    if (role !== "movements") {
      requires.push({ type: "table", schema: table.schema, name: table.name })
      if (role === "section") {
        requires.push({
          type: "table",
          schema: header!.schema,
          name: header!.name,
        })
        if (rightsFunctions && updatedByOf(table, attributeCase) !== undefined)
          requires.push(current)
      } else if (rightsFunctions) {
        requires.push(current)
      }
      const root = scopeRoot(table, header!)
      if (
        root !== undefined &&
        physical.tables.some(
          (t) =>
            t.schema === root.references.schema &&
            t.name === root.references.table
        )
      ) {
        requires.push({
          type: "table",
          schema: root.references.schema,
          name: root.references.table,
        })
      }
    }
    const unit = (sql: string, needs?: readonly CreationNode[]): SqlUnit => ({
      ...generatedUnit(sql, table.schema, parse),
      ownerObjectId: table.origin.objectId,
      module,
      generator: "posting",
      ...(needs === undefined ? {} : { requires: needs }),
    })
    const execute = `FOR EACH ROW EXECUTE FUNCTION ${relation(names.fn)}();`
    units.push(
      unit(definerTrigger(names.fn, body, { rowSecurity: "off" }), requires),
      ...executeGrants(`${relation(names.fn)}()`, []).map((sql) => unit(sql)),
      ...(role === "movements"
        ? []
        : [
            unit(
              `CREATE TRIGGER ${q(names.row)} AFTER ${role === "header" ? "UPDATE OR DELETE" : "INSERT OR UPDATE OR DELETE"} ON ${relation(table)} ${execute}`
            ),
          ]),
      unit(
        `CREATE TRIGGER ${q(names.truncate)} BEFORE TRUNCATE ON ${relation(table)} FOR EACH STATEMENT EXECUTE FUNCTION ${relation(names.fn)}();`
      )
    )
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Каскад від кореня скоупу: власна колонка скоупу таблиці (не ключ шапки й не
 * власник ТЧ — вони скоуп-колонками є лише в кореня власного виду, а той для
 * правила нескоуплений) з одноколонковим FK `ON DELETE CASCADE` на корінь.
 */
function scopeRoot(
  table: ObjectTable,
  header: ObjectTable
):
  | {
      column: string
      references: ObjectTable["foreignKeys"][number]["references"]
    }
  | undefined {
  for (const column of table.columns) {
    if (column.origin.scopeKindId === undefined) continue
    const fk = table.foreignKeys.find(
      (f) => f.columns.length === 1 && f.columns[0] === column.name
    )
    if (
      fk === undefined ||
      fk.onDelete !== "cascade" ||
      (fk.references.schema === header.schema &&
        fk.references.table === header.name)
    ) {
      continue
    }
    return { column: column.name, references: fk.references }
  }
  return undefined
}

/**
 * Умова на корінь скоупу рядка (читання повз RLS): `gone` — кореня вже немає
 * (каскад його видалення), інакше — корінь є.
 */
function rootCondition(
  root: NonNullable<ReturnType<typeof scopeRoot>>,
  column: string,
  gone: boolean
): string {
  return `${gone ? "NOT " : ""}EXISTS (SELECT 1 FROM ${relation({ schema: root.references.schema, name: root.references.table })} r WHERE r.${q(root.references.columns[0]!)} = OLD.${q(column)})`
}

/**
 * Колонки, які на проведеному рядку можуть змінитися без умов: механіка
 * (`version`, `updated_at`) і копії носіїв. Решта (без генерованих — вони
 * випливають зі змістових) — зміст. `updated_by_id` — окремо: `BEFORE`-тригер
 * авторства пише його лише під контекстом команди, тож без контексту його
 * зміна — підробка, а не механіка. Одне джерело — реєстр видів і контракт
 * носіїв.
 */
function contentColumnsOf(
  table: ObjectTable,
  attributeCase: AttributeCase,
  parse: SqlParser
): { content: string[]; updatedBy: string | undefined } {
  const allowed = new Set([
    ...mechanicsStandardNames(attributeCase),
    standardLogicalName(UPDATED_BY, attributeCase),
  ])
  const copies = copyColumns(table, parse)
  return {
    content: table.columns
      .filter(
        (c) =>
          c.generated === undefined &&
          !copies.has(c.name) &&
          !allowed.has(c.origin.standard ?? "")
      )
      .map((c) => c.name),
    updatedBy: updatedByOf(table, attributeCase),
  }
}

/** Колонка `updated_by_id` таблиці (за `origin.standard`), якщо вона є. */
function updatedByOf(
  table: ObjectTable,
  attributeCase: AttributeCase
): string | undefined {
  const standard = standardLogicalName(UPDATED_BY, attributeCase)
  return table.columns.find((c) => c.origin.standard === standard)?.name
}

function stateBody(
  entry: PostedTable,
  header: ObjectTable,
  attributeCase: AttributeCase,
  rightsFunctions: boolean,
  parse: SqlParser
): string {
  const { table, role, posted, document } = entry
  const key = rootFamilyKey(table, header)
  if (key === undefined || posted === undefined || document === undefined) {
    throw new Error(
      `internal: posted table ${table.schema}.${table.name} has no root family key`
    )
  }
  const changed = (columns: readonly string[]) =>
    columns.map((c) => `OLD.${q(c)} IS DISTINCT FROM NEW.${q(c)}`).join(" OR ")
  const { content, updatedBy } = contentColumnsOf(table, attributeCase, parse)
  // Контекст читається лише заради `updated_by_id`; без функцій прав контексту
  // немає ніколи, і зміна `updated_by_id` — зміст.
  const readsContext = rightsFunctions && updatedBy !== undefined
  const authorChange =
    updatedBy === undefined
      ? []
      : [
          readsContext
            ? `(v_action IS NULL AND ${changed([updatedBy])})`
            : changed([updatedBy]),
        ]
  const contentChanged = [
    ...(content.length === 0 ? [] : [changed(content)]),
    ...authorChange,
  ].join(" OR ")
  const root = scopeRoot(table, header)
  const lines = [
    "BEGIN",
    "  IF TG_OP = 'TRUNCATE' THEN",
    `    ${REFUSE}`,
    "  END IF;",
  ]
  if (role === "header") {
    const p = q(posted)
    const actions = postedTransitionActions(document).map(sqlLiteral).join(", ")
    lines.push(
      "  IF TG_OP = 'DELETE' THEN",
      // Відмова, поки корінь скоупу є; каскад від кореня (його вже немає)
      // проходить. Нескоуплений документ (і корінь власного виду)
      // проведеним не видаляється.
      `    IF OLD.${p} IS TRUE${root === undefined ? "" : ` AND ${rootCondition(root, root.column, false)}`} THEN`,
      `      ${REFUSE}`,
      "    END IF;",
      "    RETURN NULL;",
      "  END IF;",
      ...(rightsFunctions
        ? [
            `  SELECT c.action, c.object, c.root INTO v_action, v_object, v_root FROM ${relation(COMMAND_FUNCTIONS.current)}() AS c;`,
          ]
        : []),
      `  IF OLD.${p} IS TRUE AND NEW.${p} IS TRUE THEN`,
      ...(contentChanged === ""
        ? []
        : [`    IF ${contentChanged} THEN`, `      ${REFUSE}`, "    END IF;"]),
      `  ELSIF OLD.${p} IS DISTINCT FROM NEW.${p} THEN`
    )
    if (rightsFunctions) {
      lines.push(
        // Без контексту команди зміна `posted` — відмова: власник без
        // контексту не перемкне `posted` туди й назад, щоб змінити зміст.
        // `NULL NOT IN (…)` — `NULL`, тож «немає контексту» названо явно.
        // Контекст — саме цього документа: той самий `id` у контексті іншого
        // виду корінь цього документа не називає (як `command_root(<мітка>)`).
        `    IF v_action IS NULL OR v_action NOT IN (${actions}) OR v_object IS DISTINCT FROM ${sqlLiteral(must(kindLabelOf(document)))} OR v_root IS DISTINCT FROM NEW.${q(key)} THEN`
      )
      lines.push(`      ${REFUSE}`, "    END IF;")
    } else {
      // Контексту команди немає ніколи: будь-який перехід — відмова.
      lines.push(`    ${REFUSE}`)
    }
    lines.push("  END IF;", "  RETURN NULL;", "END")
    return withDeclare(lines, rightsFunctions)
  }
  // Рядок ТЧ: суд за станом шапки власника; при зміні власника — обох.
  // `FOR KEY SHARE`: паралельний `post` (`FOR UPDATE` шапки) чекає кінця
  // транзакції ТЧ чи навпаки.
  const hp = q(posted)
  const hk = q(key)
  const exceptions = [
    `      IF TG_OP = 'UPDATE' AND NOT (${[changed([...new Set([key, ...content])]), ...authorChange].join(" OR ")}) THEN`,
    "        CONTINUE;",
    "      END IF;",
    ...(root === undefined
      ? []
      : [
          `      IF TG_OP = 'DELETE' AND ${rootCondition(root, root.column, true)} THEN`,
          "        CONTINUE;",
          "      END IF;",
        ]),
  ]
  if (readsContext) {
    lines.push(
      `  SELECT c.action INTO v_action FROM ${relation(COMMAND_FUNCTIONS.current)}() AS c;`
    )
  }
  lines.push(
    `  FOR v_owner IN SELECT DISTINCT o FROM unnest(ARRAY[OLD.${hk}, NEW.${hk}]) AS o WHERE o IS NOT NULL LOOP`,
    `    SELECT h.${hp} INTO v_posted FROM ${relation(header)} h WHERE h.${q(headerKey(header))} = ${local("v_owner")} FOR KEY SHARE;`,
    "    IF v_posted IS TRUE THEN",
    ...exceptions,
    `      ${REFUSE}`,
    "    END IF;",
    "  END LOOP;",
    "  RETURN NULL;",
    "END"
  )
  return [
    `<<${LOCALS}>>`,
    "DECLARE",
    "  v_owner uuid;",
    "  v_posted boolean;",
    ...(readsContext ? ["  v_action text;"] : []),
    ...lines,
  ].join("\n")
}

function withDeclare(lines: string[], rightsFunctions: boolean): string {
  return rightsFunctions
    ? [
        "DECLARE",
        "  v_action text;",
        "  v_object text;",
        "  v_root uuid;",
        ...lines,
      ].join("\n")
    : lines.join("\n")
}

/** Ключ шапки — колонка, на яку вказує власник ТЧ. */
function headerKey(header: ObjectTable): string {
  const key = rootFamilyKey(header, header)
  if (key === undefined) {
    throw new Error(
      `internal: ${header.schema}.${header.name} has no root family key`
    )
  }
  return key
}

/** Вхід функцій рухів оболонки проведення (проведення «Привілейований шлях»). */
export interface MovementFunctionsInput {
  /** Контракти ядер: функції рухів є рівно там, де є `posting` (як ядра). */
  catalogCommands: readonly CatalogCommandContract[]
  rights: readonly RightsContract[]
  /** Контракти доступу: канал регістра — за `registerChannelAccess`. */
  access: readonly AccessContract[]
  registers: readonly RegisterContract[]
  objects: readonly ParsedObject[]
  /** Обгортки запитів рухів: по одній на регістр документа. */
  movementQueries: readonly MovementQueryUnit[]
  physical: PhysicalSnapshot
  attributeCase: AttributeCase
  /** Пояс проєкту: у ньому обрізають період запису. */
  timezone: string
  module: string
  /** Одиниці, на які тіло може спиратися (функції прав, сигналу, обгортки). */
  units: readonly SqlUnit[]
  parse: SqlParser
  plpgsql: PlpgsqlParser
}

/** Регістр документа: обгортка запиту, таблиця рухів і значення колонок оболонки. */
export interface MovementRegister {
  wrapper: QualifiedName
  /** Ідентичність одиниці обгортки. */
  identity: string
  table: ObjectTable
  index: number
  register: RegisterContract
  /** Колонки вставки: у порядку таблиці, без генерованих. */
  insert: string[]
  /**
   * Джерела колонок рядка рухів (без колонок без джерела) — вибірка циклу
   * матеріалізації; рядок збирається за іменем колонки, не за позицією.
   */
  values: { column: string; value: string }[]
  /** Усі колонки результату обгортки (з генерованими) — для аліасу `q`. */
  result: string[]
  recorderType: string
  recorderId: string
}

/** Колонка порядкового номера рядка запиту в `WITH ORDINALITY`. */
const ORDINAL = q("simetra_line")

/**
 * Документ — параметр функції рухів, позиційний: поле регістра теж може зватися
 * `p_id`, і гола назва в операторі над його таблицею чи рядками запиту була б
 * неоднозначною (`42702`).
 */
const DOCUMENT = "$1"

/** Змінна рядка запиту рухів у циклі матеріалізації. */
const QUERY_ROW = "v_q"

const arrayOf = (r: MovementRegister) => `v_m${r.index + 1}`
const rowOf = (r: MovementRegister) => `v_r${r.index + 1}`
const typedOf = (r: MovementRegister) => `v_t${r.index + 1}`
/** Число рядків, які змінила фаза в регістрі: `DELETE` плюс `INSERT`. */
const changedOf = (r: MovementRegister) => `v_c${r.index + 1}`

/** Число рядків останнього `INSERT` до додавання в лічильник регістра. */
const INSERTED = "v_rows"

/**
 * Носій скоупу документа — один вираз для колонки носія рухів, звуження
 * `balance_check` і скоупу `invalidate` (проведення «Події й читання для
 * контролю»): колонка скоупу шапки, у кореня виду — його ключ. Скоуплений
 * регістр під документом без колонки скоупу — дефект компілятора, тож `must`, а
 * не мовчазний пропуск.
 */
const documentCarrier = (contract: CatalogCommandContract) =>
  `v_old.${q(must(contract.scopeColumn))}`

const tableName = (t: QualifiedName) => ({ schema: t.schema, name: t.name })

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("internal: missing posting input")
  return value
}

/**
 * Привілейовані функції рухів документа (проведення «Привілейований шлях», ADR-0155):
 * `<doc>_post_movements(p_id)` і `<doc>_unpost_movements(p_id)` — `SECURITY
 * DEFINER` з порожнім `search_path` і `row_security = off`, `EXECUTE` лише
 * ролі команд. Кожна сама перевіряє контекст фази, замикає шапку, судить
 * стан і право дії; межа документа — лише в цьому SQL: `DELETE` і `INSERT`
 * мають реєстратором лише параметр, скоуп руху — скоуп шапки, прочитаної за
 * параметром, а не рядок запиту. Ядра `post`/`unpost` кличуть їх `PERFORM`-ом.
 * Регістр із каналом, чиї рухи фаза змінила, отримує `invalidate` у тій
 * самій транзакції (`docs/architecture/registers.md` «Сигнал»).
 */
export function buildMovementFunctionUnits(
  input: MovementFunctionsInput
): SqlUnit[] {
  const units: SqlUnit[] = []
  for (const contract of input.catalogCommands) {
    const { posting } = contract
    if (posting === undefined) continue
    const rights = must(
      tableRights(input.rights).find((r) => r.objectId === contract.objectId)
    )
    const registers = movementRegisters(contract, input)
    const unit = (
      sql: string,
      requires?: readonly CreationNode[]
    ): SqlUnit => ({
      ...generatedUnit(sql, contract.table.schema, input.parse),
      ownerObjectId: contract.objectId,
      module: input.module,
      generator: "posting",
      ...(requires === undefined ? {} : { requires }),
    })
    for (const post of [true, false]) {
      const fn = post
        ? posting.functions.postMovements
        : posting.functions.unpostMovements
      const sql = movementFunction(contract, rights, registers, fn, post, input)
      // Тіло plpgsql граф не читає: функції (прав, обгортки) бере
      // `bodyRequires`, а таблиці, які називає лише DML і типи, — явні ребра.
      const requires = new Map(
        [
          ...bodyRequires(sql, input),
          // Обгортки запитів — одиниці класу `movementQuery`: `bodyRequires`
          // бере лише функції, тож їхні ребра — явні.
          ...(post ? registers : []).map((r): CreationNode => ({
            type: "unit",
            identity: r.identity,
          })),
          ...[
            contract.table,
            ...registers.flatMap((r) => [
              r.table,
              ...(r.register.turnoversMonth === undefined
                ? []
                : [r.register.turnoversMonth.table]),
              ...(r.register.totals === undefined ? [] : [r.register.totals]),
            ]),
          ].map((t): CreationNode => ({ type: "table", ...tableName(t) })),
        ].map((node) => [JSON.stringify(node), node])
      )
      units.push(
        unit(sql, [...requires.values()]),
        ...executeGrants(`${qualified(fn)}(uuid)`, ["command"]).map((grant) =>
          unit(grant)
        )
      )
    }
    for (const register of registers) {
      const check = balanceCheckFunction(contract, rights, register, input)
      if (check === undefined) continue
      const requires = new Map(
        [
          ...bodyRequires(check.sql, input),
          ...[contract.table, register.table].map((t): CreationNode => ({
            type: "table",
            ...tableName(t),
          })),
        ].map((node) => [JSON.stringify(node), node])
      )
      units.push(
        unit(check.sql, [...requires.values()]),
        ...executeGrants(
          `${qualified(check.fn)}(uuid, text, timestamp with time zone)`,
          ["command"]
        ).map((grant) => unit(grant))
      )
    }
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}

/**
 * Регістри документа у фіксованому порядку (за іменем таблиці рухів, проведення
 * «Порядок замків») і розклад колонок таблиці рухів: що пише запит (колонки результату
 * обгортки), що оболонка, а що бере DEFAULT чи генерація бази.
 */
// Експорт лише для тесту `balance_check` без проходу через `movementRegisters`.
export function movementRegisters(
  contract: CatalogCommandContract,
  input: MovementFunctionsInput
): MovementRegister[] {
  const [recorderDef, lineDef, activeDef] = recorderColumns() as [
    ReturnType<typeof recorderColumns>[number],
    ReturnType<typeof recorderColumns>[number],
    ReturnType<typeof recorderColumns>[number],
  ]
  const standard = (def: typeof recorderDef) =>
    standardLogicalName(def, input.attributeCase)
  const singleton = standardLogicalName(singletonColumn(), input.attributeCase)
  const period = standardLogicalName(periodColumn(), input.attributeCase)
  const label = sqlLiteral(contract.kindLabel)
  const found = input.movementQueries
    .filter((u) => u.documentId === contract.objectId)
    .map((u) => ({
      u,
      object: must(input.objects.find((o) => o.id === u.registerId)),
      table: must(mainTableOf(input.physical, u.registerId)),
    }))
    .sort((a, b) => compareStrings(qualified(a.table), qualified(b.table)))
  return found.map(({ u, object, table }, index) => {
    const result = movementResultColumns(object, table, input.attributeCase)
    const resultNames = new Set(result.map((c) => c.name))
    const insert: string[] = []
    const values: { column: string; value: string }[] = []
    let recorderType: string | undefined
    let recorderId: string | undefined
    const assign = (column: PhysicalColumn, value: string) => {
      values.push({ column: column.name, value })
      if (column.generated === undefined) insert.push(column.name)
    }
    // Колонка без джерела (генерована, інваріант реєстратора, одинак) у
    // вибірку не входить: поле рядка лишається `NULL`, у вставку теж.
    for (const column of table.columns) {
      const name = column.origin.standard
      if (resultNames.has(column.name)) {
        const value = `q.${q(column.name)}`
        // Період обрізає оболонка: обгортка несе момент автора як є
        if (column.generated === undefined)
          assign(
            column,
            name === period
              ? recordMoment(object, value, input.timezone)
              : value
          )
      } else if (name !== undefined && name === standard(recorderDef)) {
        if (column.type === "text") {
          recorderType = column.name
          assign(column, label)
        } else {
          recorderId = column.name
          assign(column, DOCUMENT)
        }
      } else if (name !== undefined && name === standard(lineDef)) {
        assign(column, `q.${ORDINAL}`)
      } else if (name !== undefined && name === standard(activeDef)) {
        assign(column, "true")
      } else if (column.origin.scopeKindId !== undefined) {
        // Носій скоупу — шапка документа, прочитана за параметром, не рядок запиту.
        assign(column, documentCarrier(contract))
      } else if (column.origin.recorderGuard === true || name === singleton) {
        // без джерела
      } else {
        throw new Error(
          `internal: movement column ${table.name}.${column.name} has no source`
        )
      }
    }
    return {
      wrapper: { schema: u.schema, name: u.name },
      identity: u.identity,
      table,
      index,
      register: must(
        input.registers.find((r) => r.registerId === u.registerId)
      ),
      insert,
      values,
      result: result.map((c) => c.name),
      recorderType: must(recorderType),
      recorderId: must(recorderId),
    }
  })
}

function movementFunction(
  contract: CatalogCommandContract,
  rights: TableRightsContract,
  registers: readonly MovementRegister[],
  fn: QualifiedName,
  post: boolean,
  input: MovementFunctionsInput
): string {
  const action = post ? "post" : "unpost"
  const column = q(
    must(rights.actions.find((a) => a.action === "post")?.transition?.column)
  )
  const label = sqlLiteral(contract.kindLabel)
  // Регістри з каналом (гілка в оракулі, регістри «Сигнал») — той самий факт, що й
  // оракул: виклик без гілки відмовив би, а гілка без виклику мовчала б.
  const signalled = new Map(
    registers.flatMap((r) => {
      const access = registerChannelAccess(input.access, r.register)
      return access === undefined ? [] : [[r, access] as const]
    })
  )
  const slots = post
    ? registers.map((r) =>
        registerSlot(r.register, input.physical, input.attributeCase, {
          array: local(arrayOf(r)),
          recorderType: label,
          recorderId: DOCUMENT,
        })
      )
    : []
  // Регістр без слота (регістр відомостей) запит рухів може читати: старі рухи
  // документа видаляються до запиту, інакше документ, якому змінили момент, узяв
  // би за попереднє значення власне. Решту видаляють після слота.
  const removal = (slotted: boolean) =>
    registers.flatMap((r, i) =>
      (slots[i] !== undefined) !== slotted
        ? []
        : [
            `DELETE FROM ${qualified(r.table)} WHERE ${q(r.recorderType)} = ${label} AND ${q(r.recorderId)} = ${DOCUMENT};`,
            ...(signalled.has(r)
              ? [`GET DIAGNOSTICS ${changedOf(r)} = ROW_COUNT;`]
              : []),
          ]
    )
  const statements = [
    // 1. Контекст фази: функцію кличе лише ядро `post`/`unpost` команди.
    ...contextGuard(label, action, DOCUMENT),
    // 2. Замок шапки сам (у транзакції ядра він уже є) і стан на вході.
    `SELECT * INTO v_old FROM ${qualified(contract.table)} r WHERE r.${q(contract.key)} = ${DOCUMENT} FOR UPDATE;`,
    ...ifThen("NOT FOUND", [noRight]),
    ...(post
      ? ifThen(`v_old.${column} IS DISTINCT FROM false`, [posted])
      : ifThen(`v_old.${column} IS DISTINCT FROM true`, [notPosted])),
    // 3. Право дії тими самими предикатами, що й ядро.
    ...ifThen(
      `(${rightsCheck(rights, action, contract.table, "v_old", "update")}) IS NOT TRUE`,
      [noRight]
    ),
    // 4. Видалення рухів у регістрах без слота, далі запит рухів — один раз на
    // регістр.
    ...removal(false),
    ...(post ? materialise(registers) : []),
    // 5. Слот попередніх замків: до видалення рухів, регістри за порядком.
    ...slots.flatMap((slot) => slot ?? []),
    // 6. Видалення рухів цього реєстратора, регістри за порядком.
    ...removal(true),
    // 7. Вставка з масиву запиту: явний перелік колонок без генерованих.
    ...(post
      ? registers.flatMap((r) => [
          `INSERT INTO ${qualified(r.table)} (${r.insert.map(q).join(", ")}) SELECT ${r.insert.map((c) => `n.${q(c)}`).join(", ")} FROM unnest(${local(arrayOf(r))}) n;`,
          ...(signalled.has(r)
            ? [
                `GET DIAGNOSTICS ${INSERTED} = ROW_COUNT;`,
                `${changedOf(r)} := ${changedOf(r)} + ${INSERTED};`,
              ]
            : []),
        ])
      : []),
    // 8. `invalidate` (скоуп документа, регістр) — лише регістру, чиї рухи
    // фаза змінила (регістри «Сигнал»): без значень ключа, які канал без рядка розкрив би.
    ...registers.flatMap((r) => {
      const access = signalled.get(r)
      if (access === undefined) return []
      return ifThen(`${changedOf(r)} > 0`, [
        registerInvalidate(r.register.registerId, access.scope, () =>
          documentCarrier(contract)
        ),
      ])
    }),
  ]
  const declarations = [
    "v_old record;",
    ...[...signalled.keys()].map((r) => `${changedOf(r)} bigint;`),
    ...(post && signalled.size > 0 ? [`${INSERTED} bigint;`] : []),
    ...(post
      ? [
          ...(registers.length > 0 ? [`${QUERY_ROW} record;`] : []),
          ...(slots.some((s) => s !== undefined)
            ? [`${SLOT_TARGET} tid[];`]
            : []),
          ...registers.flatMap((r) => [
            `${rowOf(r)} record;`,
            `${typedOf(r)} ${qualified(r.table)};`,
            `${arrayOf(r)} ${qualified(r.table)}[];`,
          ]),
        ]
      : []),
  ]
  const body = [
    `<<${LOCALS}>>`,
    "DECLARE",
    ...indent(declarations),
    "BEGIN",
    ...indent(statements),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${qualified(fn)}(p_id uuid)\n` +
    `RETURNS void\n` +
    `LANGUAGE plpgsql VOLATILE SECURITY DEFINER\n` +
    `SET search_path = ''\n` +
    `SET row_security = off\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}

/**
 * Матеріалізація запиту рухів: один виклик обгортки на регістр, рядки — у
 * масив типу рядка таблиці рухів у порядку запиту. Цикл читає рядок запиту в
 * `record` і збирає з нього змінну типу таблиці за іменем колонок
 * (поле за полем), тож значення приводяться до типів колонок
 * (з typmod) так само, як у `INSERT`: `numeric(p,s)` округлюється, а завеликий
 * `varchar(n)` відмовляє (`22001`), не обрізається мовчки. Без приведення
 * два сирі значення давали б один ключ арбітра слота.
 */
function materialise(registers: readonly MovementRegister[]): string[] {
  return registers.flatMap((r) => {
    const aliases = [...r.result.map(q), ORDINAL].join(", ")
    return [
      `FOR ${QUERY_ROW} IN SELECT ${r.values.map((v) => `${v.value} AS ${q(v.column)}`).join(", ")} FROM ${qualified(r.wrapper)}(${DOCUMENT}) WITH ORDINALITY AS q(${aliases}) ORDER BY q.${ORDINAL} LOOP`,
      ...indent([
        // За іменем колонки, не за позицією: порядок колонок живої таблиці —
        // історія її `ALTER`, а не знімок. `record` дозволяє статичному
        // парсеру plpgsql прийняти присвоєння поля (вимога парсера проєкту, не
        // PostgreSQL). Шаблон читається з таблиці в FROM: таблиця в плані
        // оператора, тож `ALTER`, що змінює набір чи порядок колонок, скидає
        // кешований план; кожне присвоєння поля приводиться до типу й typmod
        // колонки. Зміна типу чи typmod колонки в теплій сесії — контракт
        // деплою (промоція §7.2): план присвоєння таблиці не містить. Значення не
        // проходять через JSON. У масив рядок
        // іде через змінну типу таблиці (`record` не підходить `array_append`):
        // структура `record` — власна структура таблиці, тож перенесення без зсуву.
        `SELECT n.* INTO ${rowOf(r)} FROM ${qualified(r.table)} n WHERE false;`,
        ...r.values.map(
          (v) => `${rowOf(r)}.${q(v.column)} := ${QUERY_ROW}.${q(v.column)};`
        ),
        `${typedOf(r)} := ${rowOf(r)};`,
        `${arrayOf(r)} := array_append(${arrayOf(r)}, ${typedOf(r)});`,
      ]),
      "END LOOP;",
    ]
  })
}

/**
 * Читання для контролю залишку `<doc>_<reg>_balance_check(uuid, text,
 * timestamptz)` — документ, момент, дата моменту `date` (проведення «Події й
 * читання для контролю»): `SECURITY DEFINER` з порожнім `search_path` і
 * `row_security = off`, `EXECUTE` лише ролі команд. Функція `VOLATILE`: у
 * `READ COMMITTED` кожен оператор бере новий знімок, тож читання бачить
 * закомічене до замка; в іншій ізоляції вона відмовляє (як тіло ієрархії).
 * Сама перевіряє контекст фази (`post` чи `unpost`, корінь — документ) і право
 * саме цієї дії. Результат — рядки віртуальної таблиці `balance` у її колонках,
 * звужені разом носієм документа й кодами зачеплених ключів цього реєстратора.
 * Регістр без `balance` чи коду ключа читання не має — `undefined`.
 *
 * Параметри безіменні, а змінна в запиті над балансом — з міткою блоку:
 * колонки `RETURNS TABLE` у plpgsql — теж змінні, а їхні імена дає застосунок.
 * Іменований параметр повторився б у сигнатурі (`42P13`), гола змінна була б
 * неоднозначною (`42702`).
 */
export function balanceCheckFunction(
  contract: CatalogCommandContract,
  rights: TableRightsContract,
  r: MovementRegister,
  input: MovementFunctionsInput
): { fn: QualifiedName; sql: string } | undefined {
  const found = balanceReadOf(r.register)
  if (found === undefined) return undefined
  const { table: balance, keyCode } = found
  const fn: QualifiedName = {
    schema: contract.table.schema,
    name: balanceCheckName(contract.table, r.table),
  }
  const label = sqlLiteral(contract.kindLabel)
  // Дата проведення — стандартна колонка `date` документа; її джерело —
  // `numberingDateColumn` реєстру виду (так само, як у нумерації), а не літерал.
  const document = must(input.objects.find((o) => o.id === contract.objectId))
  const date = q(must(numberingDateColumnOf(document, contract.table)).name)
  const carrier = r.table.columns.find(
    (c) => c.origin.scopeKindId !== undefined
  )
  const touched = sqlLiteral(`${r.register.registerId}:${contract.kindLabel}:`)
  const [id, moment, at] = [DOCUMENT, "$2", "$3"]
  const codes = `ARRAY(SELECT jsonb_array_elements_text(coalesce(nullif(current_setting(${sqlLiteral(TOUCHED_KEYS_SETTING)}, true), ''), '{}')::jsonb -> (${touched} || ${id}::text)))`
  const narrowing = [
    // Код ключа чужого носія під тим самим реєстратором не читається: носій
    // документа — з шапки, не з параметра.
    // Fail closed: пропуск лише коли регістр без носія; документ без колонки
    // скоупу в скоуплений регістр — дефект компілятора, не мовчазне читання всіх.
    ...(carrier === undefined
      ? []
      : [`b.${q(carrier.name)} = ${documentCarrier(contract)}`]),
    `${qualified(keyCode)}(${balance.key.map((k) => `b.${q(k)}`).join(", ")}) = ANY(${local("v_codes")})`,
  ]
  const read = (bound: string, recorder: string) =>
    `RETURN QUERY SELECT b.* FROM ${virtualTableSource(`${qualified(balance.function)}(${bound}, ${recorder})`, balance.columns)} b WHERE ${narrowing.join(" AND ")};`
  const judge = (action: "post" | "unpost") =>
    ifThen(
      `(${rightsCheck(rights, action, contract.table, "v_old", "update")}) IS NOT TRUE`,
      [noRight]
    )
  const invalidArgument = (name: string) =>
    `RAISE EXCEPTION USING ERRCODE = '${COMMAND_CORE_ERRORS.invalid.errcode}', MESSAGE = '${COMMAND_CORE_ERRORS.invalid.message}', DETAIL = '${name}';`
  const none = "NULL::text, NULL::uuid, false"
  const statements = [
    // 1. Лише `READ COMMITTED`: до замка й до читання шапки.
    ...readCommittedOnly(BALANCE_CHECK_ISOLATION_ERROR),
    // 2. Контекст фази: `post` чи `unpost` цього документа.
    ...contextGuard(label, ["post", "unpost"], id),
    `v_action := (SELECT ${relation(COMMAND_FUNCTIONS.action)}());`,
    // 3. Шапка повз RLS і право саме дії контексту.
    `SELECT * INTO v_old FROM ${qualified(contract.table)} r WHERE r.${q(contract.key)} = ${id};`,
    ...ifThen("NOT FOUND", [noRight]),
    "IF v_action = 'post' THEN",
    ...indent(judge("post")),
    "ELSE",
    ...indent(judge("unpost")),
    "END IF;",
    // 4. Звужені ключами документа: коди — з множини реєстратора цього документа.
    `v_codes := ${codes};`,
    // 5. Момент.
    `IF ${moment} = 'document' THEN`,
    ...indent([read(`v_old.${date}`, `${label}, ${id}, true`)]),
    `ELSIF ${moment} = 'current' THEN`,
    ...indent([read("NULL::timestamptz", none)]),
    `ELSIF ${moment} = 'date' THEN`,
    ...indent([
      ...ifThen(`${at} IS NULL`, [invalidArgument("p_at")]),
      read(at, none),
    ]),
    "ELSE",
    ...indent([invalidArgument("p_moment")]),
    "END IF;",
    "RETURN;",
  ]
  const body = [
    `<<${LOCALS}>>`,
    "DECLARE",
    ...indent(["v_old record;", "v_action text;", "v_codes text[];"]),
    "BEGIN",
    ...indent(statements),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  const columns = balance.columns.map((c) => `${q(c.name)} ${c.type}`)
  return {
    fn,
    sql:
      `CREATE OR REPLACE FUNCTION ${qualified(fn)}(uuid, text, timestamptz)\n` +
      `RETURNS TABLE(${columns.join(", ")})\n` +
      `LANGUAGE plpgsql VOLATILE SECURITY DEFINER\n` +
      `SET search_path = ''\n` +
      `SET row_security = off\n` +
      `AS ${tag}\n${body}\n${tag};`,
  }
}
