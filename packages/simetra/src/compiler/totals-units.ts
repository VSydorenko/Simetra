import {
  monthColumn,
  movementTypeColumn,
  periodColumn,
  qualifiedPeriodFrom,
  quoteIdent,
  recorderColumns,
  singletonColumn,
  standardLogicalName,
  TOUCHED_KEYS_SETTING,
  type AttributeCase,
  type GrantPurpose,
  type PhysicalColumn,
  type PhysicalSnapshot,
  type PhysicalTable,
} from "simetra/model"
import { tableReaders } from "./access-units"
import {
  qualified,
  type AccessContract,
  type QualifiedName,
  type RegisterContract,
} from "./contracts"
import { compareStrings } from "./diagnostics"
import { closedFunction } from "./membership-functions"
import { dollarTag } from "./movement-functions"
import { definerTrigger } from "./rights/definer"
import type { CreationNode } from "./sql/dependencies"
import { executeGrants } from "./sql/execute-grants"
import type { SqlParser } from "./sql/parse"
import { generatedUnit, type SqlUnit } from "./sql/units"
import { sqlLiteral } from "./stages/model"
import { findStandardColumn, standardColumn } from "./standard-column"
import {
  baseType,
  keyCodeFunctionName,
  totalsFunctionName,
  totalsTriggerNames,
  type TotalsOperation,
} from "./totals-names"

const q = quoteIdent

/**
 * Вбудовані функції, з яких складається тіло функції коду ключа, — підписами
 * PostgreSQL 17 (`to_regprocedure`). Кожна `IMMUTABLE` (DB-тест
 * `register-totals`), а текстові форми, що залежать від налаштувань сесії
 * (`DateStyle`, `TimeZone`, `bytea_output`, `extra_float_digits`), сюди не
 * входять: `array_to_string`, `quote_nullable(anyelement)`, `jsonb_agg`.
 * `returns` — тип результату для розбору тіла в unit-тесті.
 */
export const KEY_CODE_BUILTINS: readonly {
  signature: string
  returns: string
}[] = [
  { signature: "quote_nullable(text)", returns: "text" },
  { signature: "trim_scale(numeric)", returns: "numeric" },
  { signature: "extract(text, date)", returns: "numeric" },
  {
    signature: "extract(text, timestamp without time zone)",
    returns: "numeric",
  },
  {
    signature: "timezone(text, timestamp with time zone)",
    returns: "timestamp without time zone",
  },
  { signature: "encode(bytea, text)", returns: "text" },
  { signature: "string_agg(text, text)", returns: "text" },
  { signature: "unnest(anyarray)", returns: "anyelement" },
]

/**
 * Типи, які тіло приводить до `text` (`::text`): їхній вивід не залежить від
 * сесії. Решта (`numeric`, моменти, дати, байти) іде через функції
 * `KEY_CODE_BUILTINS` до одного з цих типів.
 */
export const KEY_CODE_TEXT_CASTS: readonly string[] = [
  "uuid",
  "smallint",
  "integer",
  "bigint",
  "boolean",
  "text",
  "character varying",
  "numeric",
]

/**
 * Код одного значення скалярного типу `type`: текст, однаковий у кожній
 * сесії, у лапках `quote_nullable` — `NULL` не збігається з рядком `'NULL'`,
 * роздільник і лапки екрановані. `numeric` — через `trim_scale` (`1.0` і
 * `1.00` під `UNIQUE` рівні), момент — секундами епохи в UTC, дата —
 * секундами епохи (без поясу), байти — `hex`.
 */
function scalarCode(type: string, value: string): string {
  const quoted = (text: string) => `quote_nullable((${text})::text)`
  switch (type) {
    case "uuid":
    case "smallint":
    case "integer":
    case "bigint":
    case "boolean":
    case "text":
    case "character varying":
      return quoted(value)
    case "numeric":
      return quoted(`trim_scale(${value})`)
    case "date":
      return quoted(`extract(epoch FROM ${value})`)
    case "timestamp with time zone":
      return quoted(`extract(epoch FROM timezone('UTC', ${value}))`)
    case "bytea":
      return quoted(`encode(${value}, 'hex')`)
    default:
      // Нового типу виміру функція коду не знає: тихий текстовий вивід міг
      // би залежати від сесії, тож краще внутрішня помилка.
      throw new Error(`internal: no key code for column type ${type}`)
  }
}

/**
 * Код колонки ключа: масив (одновимірний з нижньою межею 1, `CHECK` стадії
 * 3) — поелементно за порядком, тож `NULL` і порожній масив розрізняються.
 */
function columnCode(type: string, value: string): string {
  if (!type.endsWith("[]")) return scalarCode(type, value)
  const element = scalarCode(type.slice(0, -2), "e.v")
  return (
    `CASE WHEN ${value} IS NULL THEN 'NULL' ELSE 'ARRAY[' || ` +
    `coalesce((SELECT string_agg(${element}, ',' ORDER BY e.n) ` +
    `FROM unnest(${value}) WITH ORDINALITY AS e(v, n)), '') || ']' END`
  )
}

/** Колонки ключа таблиці рухів: носій скоупу, далі виміри в порядку файлу. */
interface KeyColumn {
  name: string
  type: string
}

/**
 * Функція коду ключа (`docs/architecture/registers.md` «Таблиці й правила
 * компілятора»): `IMMUTABLE`, тож її беруть індекси виразу; не
 * `STRICT` — `NULL` у вимірі теж дає код. Тіло — рядок під
 * `SET search_path = ''`, як у решти згенерованих `IMMUTABLE`.
 */
export function renderKeyCodeFunction(
  fn: QualifiedName,
  key: readonly KeyColumn[]
): string {
  const signature = `${qualified(fn)}(${key.map((k) => k.type).join(", ")})`
  const parts = key.map((k, i) => columnCode(k.type, `$${i + 1}`))
  const body =
    parts.length === 0 ? "SELECT ''" : `SELECT ${parts.join(" || ',' || ")}`
  return closedFunction(signature, "text", body, "data")
}

/**
 * Предикат «корінь скоупу відсутній» для рядка з носієм `carrier` (вираз):
 * корінь — ціль FK колонки носія таблиці рухів (регістри «Тригер підсумків»). Одне правило для
 * тригера підсумків і оболонки проведення: предикат є лише для FK носія з `onDelete: cascade`
 * (вид скоупу з `onRootDelete: cascade`, корінь — таблиця виду). Корінь під
 * `restrict` не зникає, поки є рядки тенанта, а зовнішній корінь завжди
 * `restrict` — і власник не має `SELECT` на таблицю ідентичності провайдера.
 * Читати повз RLS мусить викликач (`DEFINER`, `row_security = off`).
 * `undefined` — без скоупу або корінь не каскадний: перевіряти нічого.
 */
export function rootMissingPredicate(
  movements: PhysicalTable,
  carrier: string
): string | undefined {
  const root = rootOf(movements)
  if (root === undefined || !root.cascade) return undefined
  return `NOT EXISTS (SELECT FROM ${qualified(root.table)} simetra_root WHERE simetra_root.${q(root.column)} = ${carrier})`
}

/**
 * Корінь скоупу таблиці рухів — ціль FK, чия єдина колонка — носій (складені
 * FK вимірів-посилань теж містять носія). Скоуплена таблиця без такого FK —
 * дефект компілятора.
 */
function rootOf(
  movements: PhysicalTable
): { table: QualifiedName; column: string; cascade: boolean } | undefined {
  const carrier = movements.columns.find(
    (c) => c.origin.scopeKindId !== undefined
  )
  if (carrier === undefined) return undefined
  const fk = movements.foreignKeys.find(
    (f) => f.columns.length === 1 && f.columns[0] === carrier.name
  )
  if (fk === undefined)
    throw new Error(
      `internal: no carrier foreign key on ${movements.schema}.${movements.name}`
    )
  return {
    table: { schema: fk.references.schema, name: fk.references.table },
    column: fk.references.columns[0]!,
    cascade: fk.onDelete === "cascade",
  }
}

export interface TotalsInput {
  registers: readonly RegisterContract[]
  access: readonly Pick<AccessContract, "table" | "publicRead">[]
  physical: PhysicalSnapshot
  attributeCase: AttributeCase
  module: string
  parse: SqlParser
}

function tableOf(physical: PhysicalSnapshot, name: QualifiedName) {
  const found = physical.tables.find(
    (t) => t.schema === name.schema && t.name === name.name
  )
  if (found === undefined)
    throw new Error(`internal: missing register table ${qualified(name)}`)
  return found
}

function columnsOfElement(
  table: PhysicalTable,
  elementId: string
): PhysicalColumn[] {
  return table.columns.filter((c) => c.origin.elementId === elementId)
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((c, i) => c === b[i])

/**
 * Обмеження-арбітр upsert похідної таблиці: унікальність ключа `key` (без
 * одинака — він `DEFAULT true`, а не колонка вставки). Ім'я — зі знімка,
 * тож `ON CONSTRAINT` бере саме `UNIQUE NULLS NOT DISTINCT` ключа.
 */
function arbiterOf(
  table: PhysicalTable,
  key: readonly string[],
  attributeCase: AttributeCase
): string {
  const singleton = standardLogicalName(singletonColumn(), attributeCase)
  const own = (columns: readonly string[]) =>
    columns.filter(
      (c) =>
        table.columns.find((col) => col.name === c)?.origin.standard !==
        singleton
    )
  const found = [
    ...(table.primaryKey !== undefined ? [table.primaryKey] : []),
    ...table.uniques,
  ].find((u) => same(own(u.columns), key))
  if (found === undefined)
    throw new Error(`internal: no key constraint on ${table.name}`)
  return found.name
}

/** Псевдоніми рядка переходу: імена колонок застосунку їх не зачіпають. */
const SIGN = "s"
const MONTH = "mo"
const ACTIVE = "a"
const MOVEMENT_TYPE = "m"
const RECORDER_TYPE = "rt"
const RECORDER_ID = "ri"
const keyAlias = (i: number) => `k${i + 1}`
const resourceAlias = (i: number) => `r${i + 1}`

const TRANSITION: Record<TotalsOperation, string> = {
  INSERT: "REFERENCING NEW TABLE AS new_rows",
  UPDATE: "REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows",
  DELETE: "REFERENCING OLD TABLE AS old_rows",
}
// Новий рядок — зі знаком «+», старий — «−» (регістри «Тригер підсумків»).
const SOURCES: Record<TotalsOperation, readonly ("n" | "o")[]> = {
  INSERT: ["n"],
  UPDATE: ["o", "n"],
  DELETE: ["o"],
}
const SOURCE = {
  n: { table: "new_rows", sign: "1" },
  o: { table: "old_rows", sign: "-1" },
} as const

interface RegisterShape {
  register: RegisterContract
  movements: PhysicalTable
  key: KeyColumn[]
  monthExpression: string
  /** Ресурси: колонка рухів, підсумків і обороту(ів). */
  resources: {
    resourceId: string
    movement: string
    total?: string
    turnovers: { receipt: string; expense: string } | { column: string }
  }[]
  turnovers: { table: QualifiedName; arbiter: string; month: string }
  totals?: { table: QualifiedName; arbiter: string }
  columns: {
    active: string
    period: string
    movementType?: string
    recorderType: string
    recorderId: string
  }
}

function shapeOf(
  register: RegisterContract,
  physical: PhysicalSnapshot,
  attributeCase: AttributeCase
): RegisterShape | undefined {
  const turnovers = register.turnoversMonth
  if (turnovers === undefined) return undefined
  const movements = tableOf(physical, register.movements)
  const tm = tableOf(physical, turnovers.table)
  const month = standardColumn(tm, monthColumn(), attributeCase).name
  // Ключ обертів — носій, виміри, місяць (`addDerivedKey`); без місяця — ключ
  // регістра в порядку таблиці, тож і аргументи функції коду.
  const tmKey = tm.uniques.find((u) => u.columns.includes(month))
  if (tmKey === undefined)
    throw new Error(`internal: no key constraint on ${tm.name}`)
  const key = tmKey.columns
    .filter((c) => c !== month)
    .map((name) => {
      const column = movements.columns.find((c) => c.name === name)
      if (column === undefined)
        throw new Error(`internal: key column ${name} not on movements`)
      return { name, type: baseType(column.type) }
    })
  const total =
    register.totals === undefined
      ? undefined
      : tableOf(physical, register.totals)
  const [recorderDef, , activeDef] = recorderColumns()
  const recorderName = standardLogicalName(recorderDef!, attributeCase)
  const recorder = movements.columns.filter(
    (c) => c.origin.standard === recorderName
  )
  // Поліморфна пара реєстратора: мітка виду — текст, ключ — uuid.
  const recorderType = recorder.find((c) => c.type === "text")
  const recorderId = recorder.find((c) => c.type === "uuid")
  if (recorderType === undefined || recorderId === undefined)
    throw new Error(`internal: no recorder pair on ${movements.name}`)
  // Вид руху є лише в регістра залишків: оборотний лише накопичує.
  const movementType = findStandardColumn(
    movements,
    movementTypeColumn(),
    attributeCase
  )
  return {
    register,
    movements,
    key,
    monthExpression: turnovers.monthExpression,
    resources: turnovers.resources.map((resource) => {
      const column = (table: PhysicalTable) => {
        const found = columnsOfElement(table, resource.resourceId)[0]
        if (found === undefined)
          throw new Error(`internal: missing resource on ${table.name}`)
        return found.name
      }
      return {
        resourceId: resource.resourceId,
        movement: column(movements),
        ...(total === undefined ? {} : { total: column(total) }),
        turnovers:
          "column" in resource
            ? { column: resource.column }
            : { receipt: resource.receipt, expense: resource.expense },
      }
    }),
    turnovers: {
      table: turnovers.table,
      arbiter: arbiterOf(tm, [...key.map((k) => k.name), month], attributeCase),
      month,
    },
    ...(total === undefined || register.totals === undefined
      ? {}
      : {
          totals: {
            table: register.totals,
            arbiter: arbiterOf(
              total,
              key.map((k) => k.name),
              attributeCase
            ),
          },
        }),
    columns: {
      active: standardColumn(movements, activeDef!, attributeCase).name,
      period: standardColumn(movements, periodColumn(), attributeCase).name,
      ...(movementType === undefined
        ? {}
        : { movementType: movementType.name }),
      recorderType: recorderType.name,
      recorderId: recorderId.name,
    },
  }
}

/**
 * Джерело рядків переходу: вираз у `FROM`, псевдонім, знак внеску й умова.
 * Подія тригера бере таблиці переходу (`new_rows`, `old_rows`), слот проведення —
 * масив рухів і наявні рухи реєстратора; у кожного одна таблиця в `FROM`,
 * бо вираз місяця читає `period` без кваліфікатора.
 */
export interface TransitionSource {
  from: string
  alias: string
  sign: string
  where?: string
}

/** Рядки переходу під псевдонімами: знак, ключ, момент, місяць, ресурси. */
function rowsOf(
  shape: RegisterShape,
  sources: readonly TransitionSource[]
): string {
  const { columns, key, resources } = shape
  return sources
    .map(({ from, alias, sign, where }) => {
      const col = (name: string) => `${alias}.${q(name)}`
      const list = [
        `${sign} AS ${SIGN}`,
        ...key.map((k, i) => `${col(k.name)} AS ${keyAlias(i)}`),
        // Вираз місяця контракту читає `period` без кваліфікатора: у
        // FROM одна таблиця переходу, тож він її колонка.
        `${shape.monthExpression} AS ${MONTH}`,
        `${col(columns.active)} AS ${ACTIVE}`,
        ...(columns.movementType === undefined
          ? []
          : [`${col(columns.movementType)} AS ${MOVEMENT_TYPE}`]),
        `${col(columns.recorderType)} AS ${RECORDER_TYPE}`,
        `${col(columns.recorderId)} AS ${RECORDER_ID}`,
        ...resources.map((r, i) => `${col(r.movement)} AS ${resourceAlias(i)}`),
      ]
      return `SELECT ${list.join(", ")} FROM ${from} ${alias}${where === undefined ? "" : ` WHERE ${where}`}`
    })
    .join(" UNION ALL ")
}

/** Рядки переходу події тригера: таблиці переходу, знак «+» нових і «−» старих. */
function transitionRows(
  shape: RegisterShape,
  operation: TotalsOperation
): string {
  return rowsOf(
    shape,
    SOURCES[operation].map((alias) => ({
      from: SOURCE[alias].table,
      alias,
      sign: SOURCE[alias].sign,
    }))
  )
}

/** Сума ресурсу активних рядків з умовою `filter`; порожня — нуль. */
function delta(resource: number, filter?: string): string {
  const where = [`t.${ACTIVE}`, ...(filter === undefined ? [] : [filter])]
  return `coalesce(sum(t.${SIGN} * t.${resourceAlias(resource)}) FILTER (WHERE ${where.join(" AND ")}), 0)`
}

const RECEIPT = "'Receipt'"
const EXPENSE = "'Expense'"

/**
 * Upsert похідної таблиці: рядок на кожен зачеплений ключ,
 * навіть з нульовою дельтою (замок до `COMMIT`), у відсортованому порядку
 * ключа; змінені рядки з нульовими ресурсами — в `target` для видалення нульових рядків.
 */
function upsert(options: {
  table: QualifiedName
  arbiter: string
  rows: string
  where: string | undefined
  key: string[]
  keyColumns: string[]
  values: { column: string; value: string }[]
  target: string
}): string {
  const { table, key, values } = options
  const groupBy =
    key.length === 0
      ? ""
      : ` GROUP BY ${key.join(", ")} ORDER BY ${key.join(", ")}`
  const columns = [...options.keyColumns, ...values.map((v) => v.column)]
  const zero = values.map((v) => `x.${q(v.column)} = 0`).join(" AND ")
  return (
    `WITH up AS (INSERT INTO ${qualified(table)} AS x (${columns.map(q).join(", ")}) ` +
    `SELECT ${[...key, ...values.map((v) => v.value)].join(", ")} FROM (${options.rows}) t` +
    (options.where === undefined ? "" : ` WHERE ${options.where}`) +
    `${groupBy} ON CONFLICT ON CONSTRAINT ${q(options.arbiter)} DO UPDATE SET ` +
    values
      .map((v) => `${q(v.column)} = x.${q(v.column)} + excluded.${q(v.column)}`)
      .join(", ") +
    ` RETURNING x.ctid AS id, ${zero} AS zero) ` +
    `SELECT coalesce(array_agg(up.id) FILTER (WHERE up.zero), '{}') INTO ${options.target} FROM up;`
  )
}

/**
 * Кроки 2–3: upsert обертів, а для регістра залишків — і підсумків, по рядках
 * переходу `rows`. Єдиний рендер для тригера й слота попередніх замків проведення
 * (`docs/architecture/posting.md` «Привілейований шлях»): слот не має другого
 * автора підсумків, лише інші джерела рядків. `where` — умова пропуску ключів (корінь
 * скоупу, якого вже немає).
 */
function aggregateUpserts(
  shape: RegisterShape,
  rows: string,
  targets: { turnovers: string; totals: string }
): { statements: string[]; where: string | undefined } {
  const key = shape.key.map((_, i) => `t.${keyAlias(i)}`)
  const carrier = shape.key.length > 0 ? key[0]! : ""
  // Крок 0: ключі кореня, якого вже немає (каскад від його видалення),
  // пропускаються — ні upsert, ні видалення, ні множини; лише для
  // каскадного кореня (`rootMissingPredicate`).
  const missing = rootMissingPredicate(shape.movements, carrier)
  const where = missing === undefined ? undefined : `NOT (${missing})`
  const keyColumns = shape.key.map((k) => k.name)
  const statements = [
    upsert({
      table: shape.turnovers.table,
      arbiter: shape.turnovers.arbiter,
      rows,
      where,
      key: [...key, `t.${MONTH}`],
      keyColumns: [...keyColumns, shape.turnovers.month],
      values: shape.resources.flatMap((r, i) =>
        "column" in r.turnovers
          ? [{ column: r.turnovers.column, value: delta(i) }]
          : [
              {
                column: r.turnovers.receipt,
                value: delta(i, `t.${MOVEMENT_TYPE} = ${RECEIPT}`),
              },
              {
                column: r.turnovers.expense,
                value: delta(i, `t.${MOVEMENT_TYPE} = ${EXPENSE}`),
              },
            ]
      ),
      target: targets.turnovers,
    }),
  ]
  if (shape.totals !== undefined) {
    statements.push(
      upsert({
        table: shape.totals.table,
        arbiter: shape.totals.arbiter,
        rows,
        where,
        key,
        keyColumns,
        // Залишок: прихід додає, витрата віднімає.
        values: shape.resources.map((r, i) => ({
          column: r.total!,
          value: `${delta(i, `t.${MOVEMENT_TYPE} = ${RECEIPT}`)} - ${delta(i, `t.${MOVEMENT_TYPE} = ${EXPENSE}`)}`,
        })),
        target: targets.totals,
      })
    )
  }
  return { statements, where }
}

/**
 * Мітка блоку тригера: змінна в операторі над таблицею з колонками застосунку
 * йде з нею, бо вимір з іменем змінної зробив би голу назву неоднозначною
 * (`42702`).
 */
const TRIGGER_BLOCK = "shell"

/** Оператори однієї події: регістри «Тригер підсумків». */
function operationBody(
  shape: RegisterShape,
  operation: TotalsOperation,
  keyCode: QualifiedName | undefined
): string[] {
  const rows = transitionRows(shape, operation)
  const { statements, where } = aggregateUpserts(shape, rows, {
    turnovers: "v_turnovers",
    totals: "v_totals",
  })
  // Крок 4: нульові рядки зачеплених ключів — за `ctid` з upsert: рядки
  // замкнені цією транзакцією, тож ніхто їх між операторами не змінив, а
  // пошук за ключем через `=` пропустив би ключ з `NULL`.
  statements.push(
    `DELETE FROM ${qualified(shape.turnovers.table)} WHERE ctid = ANY (${TRIGGER_BLOCK}.v_turnovers);`
  )
  if (shape.totals !== undefined) {
    statements.push(
      `DELETE FROM ${qualified(shape.totals.table)} WHERE ctid = ANY (${TRIGGER_BLOCK}.v_totals);`
    )
  }
  if (keyCode !== undefined)
    statements.push(...touchedKeys(shape, rows, where, keyCode))
  return statements
}

/** Змінна plpgsql слота: `ctid` нульових рядків лишає тригер, не слот. */
export const SLOT_TARGET = "v_slot"

/**
 * Слот попередніх замків `post` (проведення «Привілейований шлях»): ті самі
 * upsert-и обертів і підсумків, що в тригера, з нульовою дельтою по множині
 * «ключі наявних рухів реєстратора» ∪ «ключі нових рядків» (`rows` — вираз
 * масиву рухів). Нульові рядки прибирає тригер, не слот. Регістр без
 * обертів (підпорядкований регістр відомостей) слота не має — `undefined`.
 */
export function registerSlot(
  register: RegisterContract,
  physical: PhysicalSnapshot,
  attributeCase: AttributeCase,
  input: { array: string; recorderType: string; recorderId: string }
): string[] | undefined {
  const shape = shapeOf(register, physical, attributeCase)
  if (shape === undefined) return undefined
  const { columns } = shape
  const rows = rowsOf(shape, [
    {
      from: qualified(shape.register.movements),
      alias: "o",
      sign: "0",
      where: `o.${q(columns.recorderType)} = ${input.recorderType} AND o.${q(columns.recorderId)} = ${input.recorderId}`,
    },
    { from: `unnest(${input.array})`, alias: "n", sign: "0" },
  ])
  return aggregateUpserts(shape, rows, {
    turnovers: SLOT_TARGET,
    totals: SLOT_TARGET,
  }).statements
}

/**
 * Крок 5 (лише регістр залишків): коди ключів кожного рядка переходу,
 * активного й ні, — до множини свого реєстратора й регістра в транзакційному
 * `simetra.touched_keys`. Значення переписується цілком (відоме обмеження
 * §5.1); порожнє чи відсутнє налаштування — порожній об'єкт.
 */
function touchedKeys(
  shape: RegisterShape,
  rows: string,
  where: string | undefined,
  keyCode: QualifiedName
): string[] {
  const setting = sqlLiteral(TOUCHED_KEYS_SETTING)
  const code = `${qualified(keyCode)}(${shape.key.map((_, i) => `t.${keyAlias(i)}`).join(", ")})`
  const owner = `(${sqlLiteral(`${shape.register.registerId}:`)} || t.${RECORDER_TYPE} || ':' || t.${RECORDER_ID}::text) COLLATE "C"`
  return [
    `SELECT jsonb_object_agg(g.k, g.codes) INTO v_set FROM (` +
      `SELECT u.k, jsonb_agg(u.code ORDER BY u.code COLLATE "C") AS codes FROM (` +
      `SELECT s.key COLLATE "C" AS k, c.code FROM jsonb_each(coalesce(nullif(current_setting(${setting}, true), ''), '{}')::jsonb) s, jsonb_array_elements_text(s.value) c(code)` +
      ` UNION SELECT ${owner}, ${code} FROM (${rows}) t` +
      (where === undefined ? "" : ` WHERE ${where}`) +
      `) u GROUP BY u.k) g;`,
    `IF v_set IS NOT NULL THEN PERFORM set_config(${sqlLiteral(TOUCHED_KEYS_SETTING)}, v_set::text, true); END IF;`,
  ]
}

/** Тіло функції тригера: гілка на подію, порожній оператор нічого не робить. */
function triggerBody(
  shape: RegisterShape,
  keyCode: QualifiedName | undefined
): string {
  const branch = (operation: TotalsOperation, index: number) => {
    const probe = SOURCE[SOURCES[operation].at(-1)!].table
    return [
      `  ${index === 0 ? "IF" : "ELSIF"} TG_OP = '${operation}' THEN`,
      `    IF NOT EXISTS (SELECT FROM ${probe}) THEN RETURN NULL; END IF;`,
      ...operationBody(shape, operation, keyCode).map((s) => `    ${s}`),
    ].join("\n")
  }
  return [
    `<<${TRIGGER_BLOCK}>>`,
    "DECLARE",
    "  v_turnovers tid[];",
    "  v_totals tid[];",
    "  v_set jsonb;",
    "BEGIN",
    ...(["INSERT", "UPDATE", "DELETE"] as const).map(branch),
    "  END IF;",
    "  RETURN NULL;",
    "END",
  ].join("\n")
}

/** Псевдонім рядка рухів спільної проєкції. */
const MOVEMENT = "mv"
const EQUALS = "OPERATOR(pg_catalog.=)"
const NEGATE = "OPERATOR(pg_catalog.-)"

/**
 * Спільна проєкція «рух → (значення ключа, знакові внески)» (`docs/architecture/registers.md`
 * «Віртуальні таблиці»): ключ, знак і фільтр `active` перерахунок, перевірка й
 * віртуальні таблиці беруть лише звідси, тож вид з проводками додасть другу
 * ногу в одному місці. Вирази — над псевдонімом `alias` рядка `movements` і
 * повністю кваліфіковані (регістри «Віртуальні таблиці»): тіла віртуальних таблиць не мають
 * `search_path`. Ключ і колонки умов — голі колонки рухів: умову на код
 * ключа планувальник переносить у гілку `UNION ALL` лише над колонкою
 * (регістри «Віртуальні таблиці»), а умови моменту й реєстратора йдуть в індекс рухів.
 */
export interface MovementProjection {
  movements: QualifiedName
  alias: string
  /** Умова «рух активний»: неактивний не входить ні в що. */
  active: string
  /** Ключ регістра (носій, виміри) у порядку аргументів функції коду. */
  key: { column: string; value: string }[]
  /** Голі колонки для умов викликача: момент і реєстратор руху. */
  period: string
  recorderType: string
  recorderId: string
  /** Місяць руху за поясом проєкту — той самий, що ключ `turnovers_month`. */
  month: string
  /** Внески одного руху за мірою; ресурси в порядку файлу. */
  resources: {
    resourceId: string
    /** Прихід і витрата (регістр залишків) чи оборот (оборотний регістр). */
    turnover: { receipt: string; expense: string } | { net: string }
    /** Внесок у залишок: прихід додає, витрата віднімає; є з `totals`. */
    balance?: string
  }[]
}

function projectionOf(shape: RegisterShape): MovementProjection {
  const turnovers = shape.register.turnoversMonth
  if (turnovers === undefined)
    throw new Error(`internal: no turnovers month for ${shape.movements.name}`)
  const mv = (name: string) => `${MOVEMENT}.${q(name)}`
  const { columns } = shape
  const type =
    columns.movementType === undefined ? undefined : mv(columns.movementType)
  // Шукана форма `CASE WHEN … OPERATOR(pg_catalog.=)`: проста `CASE x WHEN`
  // бере `=` через `search_path`.
  const is = (kind: string) => {
    if (type === undefined)
      throw new Error(`internal: no movement type on ${shape.movements.name}`)
    return `${type} ${EQUALS} ${kind}`
  }
  return {
    movements: shape.register.movements,
    alias: MOVEMENT,
    active: mv(columns.active),
    key: shape.key.map((k) => ({ column: k.name, value: mv(k.name) })),
    period: mv(columns.period),
    recorderType: mv(columns.recorderType),
    recorderId: mv(columns.recorderId),
    month: qualifiedPeriodFrom(
      mv(columns.period),
      "'month'",
      sqlLiteral(turnovers.timezone)
    ),
    resources: shape.resources.map((r) => {
      const value = mv(r.movement)
      // Нуль — типу ресурсу з typmod: міра віртуальної таблиці з самих нулів
      // тоді має масштаб ресурсу (`0.000`, а не `0`), регістри «Віртуальні таблиці».
      const column = shape.movements.columns.find((c) => c.name === r.movement)
      if (column === undefined)
        throw new Error(`internal: missing resource ${r.movement}`)
      const zero = `0::${column.type}`
      return {
        resourceId: r.resourceId,
        turnover:
          "column" in r.turnovers
            ? { net: value }
            : {
                receipt: `CASE WHEN ${is(RECEIPT)} THEN ${value} ELSE ${zero} END`,
                expense: `CASE WHEN ${is(EXPENSE)} THEN ${value} ELSE ${zero} END`,
              },
        ...(shape.totals === undefined
          ? {}
          : {
              balance: `CASE WHEN ${is(RECEIPT)} THEN ${value} WHEN ${is(EXPENSE)} THEN (${NEGATE} ${value}) ELSE ${zero} END`,
            }),
      }
    }),
  }
}

/**
 * Спільна проєкція (`MovementProjection`) регістра з місячними оборотами;
 * без них — `undefined` (похідних частин немає). Частини `totals` і
 * `turnovers_month` для перерахунку й перевірки підсумків будує з неї `partsOf`.
 */
export function derivedParts(
  register: RegisterContract,
  physical: PhysicalSnapshot,
  attributeCase: AttributeCase
): MovementProjection | undefined {
  const shape = shapeOf(register, physical, attributeCase)
  return shape === undefined ? undefined : projectionOf(shape)
}

/**
 * Похідна таблиця для перерахунку й перевірки: її ключ і ресурси як вирази
 * спільної проєкції над активним рухом. Внески рахуються тут окремо від
 * дельт тригера: перевірка — незалежний оракул тригера, а не його копія.
 */
interface DerivedPart {
  part: "totals" | "turnovers_month"
  table: QualifiedName
  /** Колонки ключа таблиці: ключ регістра, в обертах — ще й місяць. */
  keyColumns: string[]
  /** Ті самі колонки виразами над рухом. */
  keyValues: string[]
  /** Ресурсна колонка таблиці й внесок у неї одного активного руху. */
  values: { column: string; value: string }[]
}

function partsOf(shape: RegisterShape): DerivedPart[] {
  const projection = projectionOf(shape)
  const keyColumns = projection.key.map((k) => k.column)
  const keyValues = projection.key.map((k) => k.value)
  // Ресурси проєкції й форми — той самий список у тому самому порядку.
  const contribution = (i: number) => projection.resources[i]!
  const parts: DerivedPart[] = [
    {
      part: "turnovers_month",
      table: shape.turnovers.table,
      keyColumns: [...keyColumns, shape.turnovers.month],
      keyValues: [...keyValues, projection.month],
      values: shape.resources.flatMap((r, i) => {
        const turnover = contribution(i).turnover
        if ("column" in r.turnovers && "net" in turnover)
          return [{ column: r.turnovers.column, value: turnover.net }]
        if ("receipt" in r.turnovers && "receipt" in turnover)
          return [
            { column: r.turnovers.receipt, value: turnover.receipt },
            { column: r.turnovers.expense, value: turnover.expense },
          ]
        throw new Error(`internal: turnover measures of ${r.resourceId}`)
      }),
    },
  ]
  if (shape.totals !== undefined)
    parts.push({
      part: "totals",
      table: shape.totals.table,
      keyColumns,
      keyValues,
      values: shape.resources.map((r, i) => ({
        column: r.total!,
        value: contribution(i).balance!,
      })),
    })
  return parts
}

/** Активні рухи під псевдонімом проєкції. */
function activeMovements(shape: RegisterShape): string {
  const projection = projectionOf(shape)
  return `FROM ${qualified(projection.movements)} ${projection.alias} WHERE ${projection.active}`
}

/** Активні рухи під псевдонімами частини: ключ `k…`, внески `r…`. */
function activeContributions(shape: RegisterShape, part: DerivedPart): string {
  const list = [
    ...part.keyValues.map((value, i) => `${value} AS ${keyAlias(i)}`),
    ...part.values.map((v, i) => `${v.value} AS ${resourceAlias(i)}`),
  ]
  return `SELECT ${list.join(", ")} ${activeMovements(shape)}`
}

const groupByKeys = (part: DerivedPart, alias: string) =>
  part.keyColumns.length === 0
    ? ""
    : ` GROUP BY ${part.keyColumns.map((_, i) => `${alias}.${keyAlias(i)}`).join(", ")}`

/**
 * Перебудова частини з активних рухів. Нульових рядків не вставляє — те
 * саме правило, що в тригера (`docs/architecture/registers.md` «Тригер підсумків»).
 */
function rebuild(shape: RegisterShape, part: DerivedPart): string {
  const sums = part.values.map(
    (_, i) => `coalesce(sum(t.${resourceAlias(i)}), 0)`
  )
  return (
    `INSERT INTO ${qualified(part.table)} (${[...part.keyColumns, ...part.values.map((v) => v.column)].map(q).join(", ")}) ` +
    `SELECT ${[...part.keyColumns.map((_, i) => `t.${keyAlias(i)}`), ...sums].join(", ")} ` +
    `FROM (${activeContributions(shape, part)}) t${groupByKeys(part, "t")} ` +
    `HAVING NOT (${sums.map((s) => `${s} = 0`).join(" AND ")});`
  )
}

/**
 * Тіло `recalculate` (регістри «Перерахунок і перевірка»): замок рухів першим — `SHARE ROW
 * EXCLUSIVE` чекає писачів рухів, не пускає нових до `COMMIT` і, на відміну
 * від `SHARE`, конфліктує сам із собою, тож два перерахунки йдуть по черзі
 * (регістри «Перерахунок і перевірка»). Далі прості `DELETE` і `INSERT`, без `ON CONFLICT`: похідні
 * таблиці пише лише тригер рухів, а його замок не пускає.
 */
function recalculateBody(shape: RegisterShape): string {
  const parts = partsOf(shape)
  return [
    "BEGIN",
    `  LOCK TABLE ${qualified(shape.register.movements)} IN SHARE ROW EXCLUSIVE MODE;`,
    ...parts.map((p) => `  DELETE FROM ${qualified(p.table)};`),
    ...parts.map((p) => `  ${rebuild(shape, p)}`),
    "END",
  ].join("\n")
}

/**
 * Розбіжності однієї частини: обидві сторони — `UNION ALL` і групування за
 * ключем, бо групування рівняє `NULL` так само, як `UNIQUE NULLS NOT
 * DISTINCT` (з'єднання за `=` розщепило б ключ з `NULL` на «немає» й
 * «зайвий»). Відсутній рядок дорівнює нульовому (`docs/architecture/registers.md`), але показується
 * як `NULL`.
 */
function verifyPart(shape: RegisterShape, part: DerivedPart): string {
  const keys = part.keyColumns.map((_, i) => keyAlias(i))
  const expected = part.values.map((_, i) => `e${i + 1}`)
  const actual = part.values.map((_, i) => `a${i + 1}`)
  const object = (columns: string[]) =>
    `jsonb_build_object(${part.values.map((v, i) => `${sqlLiteral(v.column)}, d.${columns[i]}`).join(", ")})`
  const movements =
    `SELECT ${[...part.keyValues.map((v, i) => `${v} AS ${keys[i]}`), ...part.values.map((v, i) => `${v.value} AS ${expected[i]}`), ...actual.map((a) => `NULL AS ${a}`), "NULL AS n"].join(", ")} ` +
    activeMovements(shape)
  const stored = `SELECT ${[...part.keyColumns.map((c) => `x.${q(c)}`), ...expected.map(() => "NULL"), ...part.values.map((v) => `x.${q(v.column)}`), "1"].join(", ")} FROM ${qualified(part.table)} x`
  const grouped =
    `SELECT ${[...keys.map((k) => `u.${k}`), ...[...expected, ...actual].map((c) => `coalesce(sum(u.${c}), 0) AS ${c}`), "count(u.n) AS n"].join(", ")} ` +
    `FROM (${movements} UNION ALL ${stored}) u${groupByKeys(part, "u")}`
  return (
    `SELECT ${sqlLiteral(part.part)}::text, ` +
    `jsonb_build_object(${part.keyColumns.map((c, i) => `${sqlLiteral(c)}, to_jsonb(d.${keys[i]})`).join(", ")}), ` +
    `CASE WHEN ${expected.map((e) => `d.${e} = 0`).join(" AND ")} THEN NULL ELSE ${object(expected)} END, ` +
    `CASE WHEN d.n = 0 THEN NULL ELSE ${object(actual)} END ` +
    `FROM (${grouped}) d WHERE ${expected.map((e, i) => `d.${e} <> d.${actual[i]}`).join(" OR ")}`
  )
}

/**
 * Тіло `verify`: один оператор — один знімок для обох таблиць і рухів, тож
 * паралельний запис рухів не дає хибної розбіжності.
 */
function verifyBody(shape: RegisterShape): string {
  return `${partsOf(shape)
    .map((p) => verifyPart(shape, p))
    .join(" UNION ALL ")} ORDER BY 1, 2`
}

/**
 * Функція обслуговування підсумків (`docs/architecture/registers.md`): `SECURITY DEFINER` з порожнім
 * `search_path` і `row_security = off` — бачить усі рядки повз RLS, тож
 * результат не залежить від ролі, що кличе; виконує лише власник.
 */
function maintenanceFunction(
  fn: QualifiedName,
  returns: string,
  language: "plpgsql" | "sql STABLE",
  body: string
): string {
  const tag = dollarTag(body)
  return (
    `CREATE OR REPLACE FUNCTION ${qualified(fn)}()\n` +
    `RETURNS ${returns}\n` +
    `LANGUAGE ${language} SECURITY DEFINER\n` +
    `SET search_path = ''\n` +
    `SET row_security = off\n` +
    `AS ${tag}\n${body}\n${tag};`
  )
}

/**
 * Ролі, яким `EXECUTE` функції коду: читачі трьох таблиць регістра
 * (`tableReaders`) — PostgreSQL перевіряє `EXECUTE` функції виразу індексу,
 * коли пише чи планує таблицю.
 */
function keyCodePurposes(
  shape: RegisterShape,
  access: TotalsInput["access"]
): GrantPurpose[] {
  const tables = [
    shape.register.movements,
    shape.turnovers.table,
    ...(shape.totals === undefined ? [] : [shape.totals.table]),
  ]
  const purposes = new Set<GrantPurpose>()
  for (const contract of access) {
    if (
      !tables.some(
        (t) =>
          t.schema === contract.table.schema && t.name === contract.table.name
      )
    )
      continue
    for (const purpose of tableReaders(contract)) purposes.add(purpose)
  }
  return [...purposes]
}

/**
 * Генератор `totals` (регістри «Тригер підсумків»): на кожну таблицю рухів
 * регістра з місячними оборотами — функція тригера `SECURITY DEFINER` від
 * власника з `row_security = off` (похідні таблиці й корінь скоупу пише й
 * читає власник повз RLS; результат не залежить від того, хто пише рухи) і
 * три операторні тригери, функції перерахунку й перевірки (лише власнику);
 * регістр залишків — ще й функція коду ключа.
 * Тригер не читає режиму запису: підсумки — інваріант (ADR-0026).
 */
export function buildTotalsUnits(input: TotalsInput): SqlUnit[] {
  const units: SqlUnit[] = []
  const add = (
    sql: string,
    owner: string,
    schema: string,
    requires?: readonly CreationNode[]
  ) => {
    const unit: SqlUnit = {
      ...generatedUnit(sql, schema, input.parse),
      module: input.module,
      generator: "totals",
      ownerObjectId: owner,
      ...(requires === undefined ? {} : { requires }),
    }
    units.push(unit)
    return unit
  }
  for (const register of input.registers) {
    const shape = shapeOf(register, input.physical, input.attributeCase)
    if (shape === undefined) continue
    const owner = register.registerId
    const { schema } = register.movements
    const keyCode =
      shape.totals === undefined
        ? undefined
        : keyCodeFunctionName(register.movements)
    const requires: CreationNode[] = [
      { type: "table", ...shape.turnovers.table },
      ...(shape.totals === undefined
        ? []
        : [{ type: "table" as const, ...shape.totals.table }]),
    ]
    const found = rootOf(shape.movements)
    const root = found?.cascade === true ? found.table : undefined
    if (
      root !== undefined &&
      input.physical.tables.some(
        (t) => t.schema === root.schema && t.name === root.name
      )
    )
      requires.push({ type: "table", ...root })
    if (keyCode !== undefined) {
      const fn = add(renderKeyCodeFunction(keyCode, shape.key), owner, schema)
      requires.push({ type: "unit", identity: fn.identity })
      const signature = `${qualified(keyCode)}(${shape.key.map((k) => k.type).join(", ")})`
      for (const sql of executeGrants(
        signature,
        keyCodePurposes(shape, input.access)
      ))
        add(sql, owner, schema)
    }
    const fn = totalsFunctionName(register.movements)
    add(
      definerTrigger(fn, triggerBody(shape, keyCode), { rowSecurity: "off" }),
      owner,
      schema,
      requires
    )
    for (const sql of executeGrants(`${qualified(fn)}()`, []))
      add(sql, owner, schema)
    for (const { operation, trigger } of totalsTriggerNames(
      register.movements
    )) {
      add(
        `CREATE TRIGGER ${q(trigger)} AFTER ${operation} ON ${qualified(register.movements)} ${TRANSITION[operation]} FOR EACH STATEMENT EXECUTE FUNCTION ${qualified(fn)}();`,
        owner,
        schema
      )
    }
    const maintenance = register.totalsMaintenance
    if (maintenance === undefined)
      throw new Error(`internal: no totals maintenance for ${owner}`)
    // Тіло plpgsql граф не читає: таблиці перерахунку — явні ребра.
    add(
      maintenanceFunction(
        maintenance.recalculate,
        "void",
        "plpgsql",
        recalculateBody(shape)
      ),
      owner,
      schema,
      [
        { type: "table", ...register.movements },
        ...partsOf(shape).map((p) => ({
          type: "table" as const,
          ...p.table,
        })),
      ]
    )
    add(
      maintenanceFunction(
        maintenance.verify,
        "TABLE(part text, key jsonb, expected jsonb, actual jsonb)",
        "sql STABLE",
        verifyBody(shape)
      ),
      owner,
      schema
    )
    for (const fn of [maintenance.recalculate, maintenance.verify])
      for (const sql of executeGrants(`${qualified(fn)}()`, []))
        add(sql, owner, schema)
  }
  return units.sort((a, b) => compareStrings(a.identity, b.identity))
}
