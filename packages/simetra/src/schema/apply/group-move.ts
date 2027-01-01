import {
  findStyleFreeColumn,
  sqlLiteral,
  type Node,
  type SqlParser,
} from "simetra/compiler"
import {
  clipBytes,
  DEFERRED_COLUMN_PREFIX,
  isObjectTable,
  lineNumberColumn,
  makeObjectName,
  quoteIdent,
  standardLogicalName,
  tabularParentColumn,
  type CatalogColumn,
  type CatalogModel,
  type CatalogTable,
  type ObjectTable,
  type PhysicalColumn,
  type PhysicalSnapshot,
  type PhysicalTable,
} from "simetra/model"
import type { EngineDiagnostic, EngineSetting, LockedTable } from "../engine"
import { applyDiagnostic } from "./diagnostic"
import type { ApplyTransaction } from "./port"
import { isTableOf, ordered, temporaryNames } from "./promotion"
import { castExpression } from "./promotion/data"
import { DATA_SETTINGS, GROUP_WRITE_SETTINGS } from "./settings"
import { intentStep, type PlanStep } from "./steps"
import { tableKey } from "./table-key"

/**
 * Перехід групи прийнятих таблиць у види (спека промоції §5): доля кожної
 * колонки з трьох знань — опису групи, фізичних знімків до й після та каталогу
 * вихідного стану — і кроки 1–5 транзакції. Обчислення бачить лише старий стан,
 * тож ні порядок таблиць, ні цикл посилань значень не міняють.
 */

/**
 * Опис групи — внутрішній вхід T2 (спека промоції §4); файл опису й відмови
 * за текстом виразу дає мутація `promote`. Нової назви таблиці опис не несе:
 * пару «стара → нова» знає ідентичність.
 */
export interface GroupDescription {
  tables: GroupTableDescription[]
}

export interface GroupTableDescription {
  /** Стара назва прийнятої таблиці. */
  table: { schema: string; name: string }
  /** Нова фізична колонка → скалярний вираз у старих назвах. */
  values: { column: string; expression: string }[]
  /** У порядку опису: наступне з'єднання читає рядок попереднього. */
  joins?: GroupJoin[]
  /** Порядок рядків ТЧ за старими колонками; далі завжди йде ключ. */
  order?: { column: string; direction: "asc" | "desc" }[]
}

/** Рядок іншої таблиці: рівність її колонок виразам у старих назвах. */
export interface GroupJoin {
  alias: string
  schema: string
  table: string
  on: { column: string; expression: string }[]
}

/** Група, готова до кроків. Лише дані: секція артефакту бере її як є. */
export interface GroupMove {
  /** Власник раніше за свою ТЧ, далі за старою назвою. */
  tables: GroupTable[]
}

export interface GroupTable {
  /** `id` об'єкта чи ТЧ: той самий до й після. */
  id: string
  schema: string
  from: string
  to: string
  /** `to: null` — новий ключ інший, старий знімається (регістр відомостей). */
  primaryKey: { from: string; to: string | null }
  /** Колонки старого первинного ключа у старих назвах. */
  key: string[]
  /** Колонки, що стають реквізитом на місці. */
  kept: { from: string; to: string }[]
  deferred: DeferredColumn[]
  /** Нові колонки, значення яких обчислено у старих назвах. */
  computed: ComputedColumn[]
  joins: GroupTableJoin[]
  /** Скоуп рядка ТЧ: береться з нового рядка власника під час запису. */
  ownerScope?: OwnerScope
}

export interface ComputedColumn {
  column: string
  type: string
  expression: string
  /** Номер рядка ТЧ: значення залежить від інших рядків таблиці. */
  overRows?: true
  /** Немає — приведення до типу реквізиту нічого втратити не може. */
  own?: OwnType
}

export const OWN_COMPARES = ["value", "text", "number", "digits"] as const

/**
 * Власний тип виразу (спека промоції §8.2, «Втрата»): базовий, без домену й
 * довжини, бо домен чи `character` без довжини самі обрізали б значення.
 */
export interface OwnType {
  type: string
  /**
   * Чим порівняти значення, приведене до типу реквізиту, з виразом: `value` —
   * рівністю власного типу; `text` — текстом, коли рівності чи приведення назад
   * немає, а для рядкового реквізиту завжди: обрізаний рядок назад не
   * приводиться; `number` — як `numeric`; `digits` — так само, але незначущий
   * нуль на початку тексту теж втрата.
   */
  compare: (typeof OWN_COMPARES)[number]
}

/** З'єднання й реквізити, чий вираз читає його прямо чи через наступне. */
export interface GroupTableJoin extends GroupJoin {
  readers: string[]
}

export interface OwnerScope {
  column: string
  type: string
  /** Колонка рядка ТЧ з посиланням на власника. */
  parent: string
  owner: { schema: string; table: string; key: string; column: string }
}

/**
 * Що стара колонка перестає тримати — зі своїм значенням: повернення назад
 * (спека промоції §8.5) ставить його знову. Немає поля — колонка цього не мала.
 */
export interface ColumnReleases {
  /** Вираз обчислюваної колонки. */
  expression?: string
  /** Поточного значення послідовності тут немає: воно — дані, а не форма. */
  identity?: NonNullable<CatalogColumn["identity"]> & IdentityOptions
  default?: string
  /** Домен: його `NOT NULL` і `CHECK` спинили б новий рядок без значення. */
  domain?: string
  notNull?: true
}

/** Параметри послідовності identity-колонки; числа — текстом, як `bigint`. */
export interface IdentityOptions {
  start: string
  increment: string
  min: string
  max: string
  cache: string
  cycle: boolean
}

/** Стара колонка, що чекає команди «прибрати». */
export interface DeferredColumn {
  from: string
  to: string
  /** Тип після відкладення: у доменної колонки — базовий тип домену. */
  type: string
  collation?: CatalogColumn["collation"]
  /**
   * `taken` — реквізит бере її голою; `read` — її читає лише вираз; `unused` —
   * ніхто не бере, і підсумок плану називає її.
   */
  use: "taken" | "read" | "unused"
  releases: ColumnReleases
}

/**
 * Порядок звільнення, який приймає Postgres, — один на всю таблицю: тип не
 * міняється, доки колонку читає обчислювана, а `NOT NULL` тримає identity.
 */
const RELEASES = [
  "expression",
  "identity",
  "default",
  "domain",
  "notNull",
] as const satisfies readonly (keyof ColumnReleases)[]

function releaseSql(
  c: DeferredColumn,
  release: (typeof RELEASES)[number]
): string {
  switch (release) {
    case "expression":
      return "DROP EXPRESSION"
    case "identity":
      return "DROP IDENTITY"
    case "default":
      return "DROP DEFAULT"
    case "domain":
      return `TYPE ${c.type}${c.collation === undefined ? "" : ` COLLATE ${qualified(c.collation.schema ?? "pg_catalog", c.collation.name)}`}`
    case "notNull":
      return "DROP NOT NULL"
  }
}

/** Факти живої колонки, яких модель каталогу не несе. */
export interface LiveColumn {
  /** Справжній базовий тип доменної колонки, з модифікатором. */
  domainBase?: string
  /** Ланки ланцюжка доменів: від домену колонки до найглибшого. */
  domains?: DomainLink[]
  /** Мітки енаму, коли базовий тип — енам. */
  enumLabels?: string[]
  /**
   * Порядок сортування колонки, коли він не типовий для базового типу. Модель
   * каталогу порівнює його з типом домену, тож власного порядку домену не несе.
   */
  collation?: { schema: string; name: string }
  identity?: IdentityOptions
}

export interface DomainLink {
  schema: string
  name: string
  notNull: boolean
  /** `CHECK` самої ланки; колонку в них називає `VALUE`. */
  checks: { name: string; definition: string }[]
}

/** Ключ — `columnFactKey`; рядок є для кожної колонки таблиць. */
export type LiveColumns = ReadonlyMap<string, LiveColumn>

export const columnFactKey = (
  schema: string,
  table: string,
  column: string
): string => JSON.stringify([schema, table, column])

export type GroupMoveResult =
  { ok: true; move: GroupMove } | { ok: false; diagnostics: EngineDiagnostic[] }

const byCodeUnit = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0

export const qualified = (schema: string, name: string): string =>
  `${quoteIdent(schema)}.${quoteIdent(name)}`

/** Перевод рядка, щоб коментар `--` у виразі не ковтнув решти оператора. */
export const wrapped = (expression: string): string => `(\n${expression}\n)`

export const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i])

const NAME_BYTES = 63

/**
 * Ім'я відкладеної колонки: `simetra_old_<ім'я>`, обрізане за байтами, як ім'я
 * обрізав би Postgres; зайняте дістає номер, який обрізання не чіпає.
 */
function deferredName(column: string, taken: Set<string>): string {
  const plain = new TextDecoder().decode(
    clipBytes(
      new TextEncoder().encode(`${DEFERRED_COLUMN_PREFIX}${column}`),
      NAME_BYTES
    )
  )
  let name = plain
  for (let n = 1; taken.has(name); n++)
    name = makeObjectName(
      `${DEFERRED_COLUMN_PREFIX}${column}`,
      undefined,
      String(n)
    )
  taken.add(name)
  return name
}

/** Псевдонім з'єднання → колонки його таблиці у вихідному стані. */
const joinedColumns = (
  joins: readonly GroupJoin[],
  sources: readonly CatalogTable[]
): Map<string, ReadonlySet<string>> =>
  new Map(
    joins.map((j) => [
      j.alias,
      new Set(
        tableNamed(sources, { schema: j.schema, name: j.table })?.columns.map(
          (c) => c.name
        )
      ),
    ])
  )

interface ExpressionReads {
  /** Вираз — рівно ця колонка своєї таблиці. */
  bare?: string
  /** Колонки своєї таблиці, які вираз читає. */
  columns: Set<string>
  /** Псевдоніми з'єднань, які вираз читає прямо. */
  aliases: Set<string>
}

/** Що вираз бере зі своєї таблиці й зі з'єднань. */
function expressionReads(
  expression: string,
  table: { name: string; columns: ReadonlySet<string> },
  /** Псевдонім → колонки його таблиці. */
  joined: ReadonlyMap<string, ReadonlySet<string>>,
  parse: SqlParser
): ExpressionReads {
  const parsed = parse(`SELECT ${expression}\n`)
  const statement = parsed.ok ? parsed.statements[0]?.stmt : undefined
  const target =
    statement !== undefined && "SelectStmt" in statement
      ? statement.SelectStmt.targetList?.[0]
      : undefined
  // Текст виразу судить `promote`, тож тут це зламаний конвеєр
  if (target === undefined || !("ResTarget" in target))
    throw new Error(`group expression cannot be parsed: ${expression}`)
  /** Колонки за посиланням; рядок цілим (`t.*`, `t`) читає всі. */
  const referenced = (fields: readonly Node[]): string[] => {
    const names = fields.map((f) => ("String" in f ? f.String.sval : undefined))
    const last = names.at(-1)
    if (names.length > 1 && names.at(-2) !== table.name) return []
    if (last !== undefined && table.columns.has(last)) return [last]
    return last === undefined || (names.length === 1 && last === table.name)
      ? [...table.columns]
      : []
  }
  /** Псевдонім за посиланням; голе чуже ім'я — колонка або рядок джерела. */
  const aliasOf = (fields: readonly Node[]): string | undefined => {
    const names = fields.map((f) => ("String" in f ? f.String.sval : undefined))
    const last = names.at(-1)
    if (names.length > 1)
      return [...joined.keys()].find((a) => a === names.at(-2))
    if (last === undefined || table.columns.has(last)) return undefined
    return [...joined].find(([a, own]) => a === last || own.has(last))?.[0]
  }
  const columns = new Set<string>()
  const aliases = new Set<string>()
  const walk = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return
    if ("ColumnRef" in node) {
      const { fields } = node.ColumnRef as { fields?: Node[] }
      for (const c of referenced(fields ?? [])) columns.add(c)
      const alias = aliasOf(fields ?? [])
      if (alias !== undefined) aliases.add(alias)
      return
    }
    for (const value of Object.values(node)) walk(value)
  }
  walk(target)
  const value = target.ResTarget.val
  const fields =
    value !== undefined && "ColumnRef" in value
      ? (value.ColumnRef.fields ?? [])
      : []
  const last = fields.at(-1)
  const bare =
    fields.length <= 2 && last !== undefined && "String" in last
      ? referenced(fields).find((c) => c === last.String.sval)
      : undefined
  return { ...(bare === undefined ? {} : { bare }), columns, aliases }
}

const found = <T>(value: T | undefined, what: string): T => {
  // Опис і знімки звірено до побудови: відсутнє тут — зламаний конвеєр
  if (value === undefined) throw new Error(`group move: no ${what}`)
  return value
}

const tableNamed = <T extends { schema: string; name: string }>(
  tables: readonly T[],
  at: { schema: string; name: string }
): T | undefined =>
  tables.find((t) => t.schema === at.schema && t.name === at.name)

/** Номер рядка ТЧ у будь-якому стилі імен проєкту. */
const isLineNumber = (c: PhysicalColumn): boolean =>
  (["camelCase", "snake_case"] as const).some(
    (style) =>
      c.origin.standard === standardLogicalName(lineNumberColumn(), style)
  )

/** Рядок ТЧ, його власник і значення, які платформа виводить сама. */
interface Section {
  parent: PhysicalColumn
  lineNumber: PhysicalColumn
  /** Стара колонка з єдиним ключем на первинний ключ старого власника. */
  reference?: string
  scope?: OwnerScope
}

function sectionOf(
  now: ObjectTable,
  live: CatalogTable,
  p: GroupMoveInput
): Section | undefined {
  if (now.origin.tabularSectionId === undefined) return undefined
  const { objectId } = now.origin
  const isOwner = (t: PhysicalTable) => isTableOf(t, objectId)
  const owner = found(p.after.tables.find(isOwner), `owner of ${now.name}`)
  const parent = found(
    findStyleFreeColumn(now, tabularParentColumn()),
    `owner reference in ${now.name}`
  )
  const lineNumber = found(
    now.columns.find(isLineNumber),
    `line number in ${now.name}`
  )
  const was = p.before.tables.find(isOwner)
  const ownerKey =
    was === undefined
      ? undefined
      : tableNamed(p.catalog.tables, was)?.primaryKey?.columns
  const references = live.foreignKeys.filter(
    (k) =>
      was !== undefined &&
      ownerKey !== undefined &&
      k.columns.length === 1 &&
      k.references.schema === was.schema &&
      k.references.table === was.name &&
      sameList(k.references.columns, ownerKey)
  )
  // Рядок ТЧ кореня скоупу несе скоуп у самому посиланні на власника
  const scope = now.columns.find(
    (c) => c !== parent && c.origin.scopeKindId !== undefined
  )
  return {
    parent,
    lineNumber,
    ...(references.length === 1
      ? { reference: references[0]!.columns[0]! }
      : {}),
    ...(scope === undefined
      ? {}
      : {
          scope: {
            column: scope.name,
            type: scope.type,
            parent: parent.name,
            owner: {
              schema: owner.schema,
              table: owner.name,
              key: found(
                owner.primaryKey?.columns[0],
                `primary key of ${owner.name}`
              ),
              column: found(
                owner.columns.find(
                  (c) => c.origin.scopeKindId === scope.origin.scopeKindId
                ),
                `scope of ${owner.name}`
              ).name,
            },
          },
        }),
  }
}

export interface GroupMoveInput {
  group: GroupDescription
  /** Фізичні знімки моделі до й після переходу: ідентичність таблиць. */
  before: Pick<PhysicalSnapshot, "tables">
  after: Pick<PhysicalSnapshot, "tables">
  /**
   * Каталог вихідного стану: форма старих колонок і назви, яких знімок моделі
   * не знає, — відкладене попереднім переходом.
   */
  catalog: Pick<CatalogModel, "tables">
  /** `readLiveColumns` таблиць групи з тієї самої цілі. */
  columns: LiveColumns
  parse: SqlParser
}

const LIVE_COLUMNS_SQL = `
WITH RECURSIVE a AS (
  SELECT n.nspname::text AS schema, c.relname::text AS "table",
    a.attname::text AS "column", a.attrelid, a.attnum, a.attidentity, a.attcollation,
    a.atttypid AS root, a.atttypid AS type, a.atttypmod AS typmod, 0 AS depth
  FROM pg_catalog.json_to_recordset($1::pg_catalog.json) AS x(schema text, name text)
  JOIN pg_catalog.pg_namespace n ON n.nspname = x.schema
  JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = x.name
  JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT a.schema, a."table", a."column", a.attrelid, a.attnum, a.attidentity, a.attcollation,
    a.root, t.typbasetype, t.typtypmod, a.depth + 1
  FROM a JOIN pg_catalog.pg_type t ON t.oid = a.type AND t.typtype = 'd'
)
SELECT a.schema, a."table", a."column",
  CASE WHEN a.type <> a.root THEN pg_catalog.format_type(a.type, a.typmod) END AS "domainBase",
  CASE WHEN a.type <> a.root THEN (
    SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
      'schema', dn.nspname, 'name', dt.typname, 'notNull', dt.typnotnull,
      'checks', (
        SELECT coalesce(pg_catalog.json_agg(pg_catalog.json_build_object(
          'name', k.conname, 'definition', pg_catalog.pg_get_constraintdef(k.oid)
        ) ORDER BY k.conname), '[]'::pg_catalog.json)
        FROM pg_catalog.pg_constraint k WHERE k.contypid = dt.oid AND k.contype = 'c')
    ) ORDER BY l.depth)
    FROM a l JOIN pg_catalog.pg_type dt ON dt.oid = l.type AND dt.typtype = 'd'
    JOIN pg_catalog.pg_namespace dn ON dn.oid = dt.typnamespace
    WHERE l.attrelid = a.attrelid AND l.attnum = a.attnum) END AS domains,
  CASE WHEN t.typtype = 'e' THEN (
    SELECT coalesce(pg_catalog.json_agg(e.enumlabel ORDER BY e.enumsortorder), '[]'::pg_catalog.json)
    FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid) END AS "enumLabels",
  CASE WHEN a.attcollation <> t.typcollation THEN (
    SELECT pg_catalog.json_build_object('schema', cn.nspname, 'name', co.collname)
    FROM pg_catalog.pg_collation co JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace
    WHERE co.oid = a.attcollation) END AS collation,
  s.seqstart::text AS start, s.seqincrement::text AS increment,
  s.seqmin::text AS min, s.seqmax::text AS max, s.seqcache::text AS cache,
  s.seqcycle AS cycle
FROM a
JOIN pg_catalog.pg_type t ON t.oid = a.type AND t.typtype <> 'd'
LEFT JOIN pg_catalog.pg_depend d ON a.attidentity <> ''
  AND d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
  AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass
  AND d.refobjid = a.attrelid AND d.refobjsubid = a.attnum AND d.deptype = 'i'
LEFT JOIN pg_catalog.pg_sequence s ON s.seqrelid = d.objid
`

/**
 * Факти колонок живої цілі для `buildGroupMove`. Запит — у точці збереження під
 * `search_path = pg_catalog, pg_temp`, щоб `format_type` кваліфікував тип, а
 * налаштування транзакції лишилось своїм.
 */
export async function readLiveColumns(
  tx: ApplyTransaction,
  tables: readonly { schema: string; name: string }[]
): Promise<LiveColumns> {
  await tx.query("SAVEPOINT simetra_group_columns")
  await tx.query(
    "SELECT pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true)"
  )
  const rows = await tx.query<
    {
      schema: string
      table: string
      column: string
      domainBase: string | null
      domains: DomainLink[] | null
      enumLabels: string[] | null
      collation: { schema: string; name: string } | null
      start: string | null
    } & Omit<IdentityOptions, "start">
  >(LIVE_COLUMNS_SQL, [
    JSON.stringify(tables.map((t) => ({ schema: t.schema, name: t.name }))),
  ])
  await tx.query("ROLLBACK TO SAVEPOINT simetra_group_columns")
  await tx.query("RELEASE SAVEPOINT simetra_group_columns")
  return new Map(
    rows.map((r) => [
      columnFactKey(r.schema, r.table, r.column),
      {
        ...(r.domainBase === null ? {} : { domainBase: r.domainBase }),
        ...(r.domains === null ? {} : { domains: r.domains }),
        ...(r.enumLabels === null ? {} : { enumLabels: r.enumLabels }),
        ...(r.collation === null ? {} : { collation: r.collation }),
        ...(r.start === null
          ? {}
          : {
              identity: {
                start: r.start,
                increment: r.increment,
                min: r.min,
                max: r.max,
                cache: r.cache,
                cycle: r.cycle,
              },
            }),
      },
    ])
  )
}

/** `GroupMove` з опису групи. Порядок таблиць і значень входу нічого не міняє. */
export function buildGroupMove(p: GroupMoveInput): GroupMoveResult {
  const diagnostics: EngineDiagnostic[] = []
  const tables: { section: boolean; table: GroupTable }[] = []
  for (const given of p.group.tables) {
    const { schema, name } = given.table
    const at = `${schema}.${name}`
    const was = found(tableNamed(p.before.tables, given.table), `table ${at}`)
    if (!isObjectTable(was)) throw new Error(`group move: ${at} has no object`)
    const id = was.origin.tabularSectionId ?? was.origin.objectId
    const now = found(
      p.after.tables.filter(isObjectTable).find((t) => isTableOf(t, id)),
      `table of ${id} after the move`
    )
    if (now.schema !== schema)
      throw new Error(`group move: ${at} would change its schema`)
    const live = found(
      tableNamed(p.catalog.tables, given.table),
      `table ${at} in the catalog`
    )
    const section = sectionOf(now, live, p)
    const derived = derivedValues(given, now, section)
    if (derived.length > 0) {
      diagnostics.push(
        ...derived.map((d) =>
          applyDiagnostic("promote.owner-value-derived", "error", {
            table: `${schema}.${name}`,
            ...d,
          })
        )
      )
      continue
    }
    tables.push({
      section: section !== undefined,
      table: groupTable({
        given,
        id,
        live,
        now,
        section,
        known: new Set(was.columns.map((c) => c.name)),
        columns: p.columns,
        sources: p.catalog.tables,
        parse: p.parse,
      }),
    })
  }
  if (diagnostics.length > 0) return { ok: false, diagnostics }
  tables.sort(
    (a, b) =>
      Number(a.section) - Number(b.section) ||
      byCodeUnit(a.table.schema, b.table.schema) ||
      byCodeUnit(a.table.from, b.table.from)
  )
  return { ok: true, move: { tables: tables.map((t) => t.table) } }
}

type DerivedValue = {
  column: string
  value: "scope" | "owner" | "lineNumber" | "platform"
}

/**
 * Опис дає значення лише реквізиту: власному, стандартному чи носію скоупу.
 * Решту колонок виду — копію носія прав, колонку пошуку, сторожа реєстратора —
 * платформа заповнює сама, і копія мовчки затерла б узяте старе значення.
 */
const isAttribute = ({ origin }: PhysicalColumn): boolean =>
  origin.elementId !== undefined ||
  origin.standard !== undefined ||
  origin.scopeKindId !== undefined

/** Значення опису, які платформа виводить сама (спека промоції §4). */
function derivedValues(
  given: GroupTableDescription,
  now: PhysicalTable,
  section: Section | undefined
): DerivedValue[] {
  const platform = new Set(
    now.columns.filter((c) => !isAttribute(c)).map((c) => c.name)
  )
  return given.values.flatMap(({ column }): DerivedValue[] =>
    platform.has(column)
      ? [{ column, value: "platform" }]
      : section === undefined
        ? []
        : column === section.scope?.column
          ? [{ column, value: "scope" }]
          : column === section.lineNumber.name
            ? [{ column, value: "lineNumber" }]
            : column === section.parent.name && section.reference !== undefined
              ? [{ column, value: "owner" }]
              : []
  )
}

/** Таблиця групи: доля кожної старої колонки (спека промоції §5, таблиця). */
function groupTable(p: {
  given: GroupTableDescription
  id: string
  live: CatalogTable
  now: PhysicalTable
  section: Section | undefined
  /** Колонки моделі до переходу; решту каталогу вже відкладено раніше. */
  known: ReadonlySet<string>
  columns: LiveColumns
  /** Таблиці вихідного стану: колонки джерел з'єднань. */
  sources: readonly CatalogTable[]
  parse: SqlParser
}): GroupTable {
  const { given, live, now, section } = p
  const oldKey = found(live.primaryKey, `primary key of ${live.name}`)
  const joins = given.joins ?? []
  const own = {
    name: live.name,
    columns: new Set(live.columns.map((c) => c.name)),
  }
  const joined = joinedColumns(joins, p.sources)
  const reads = (expression: string) =>
    expressionReads(expression, own, joined, p.parse)
  const ownColumn = (column: string) =>
    `${quoteIdent(live.name)}.${quoteIdent(column)}`

  const values = [
    ...given.values,
    ...(section?.reference === undefined
      ? []
      : [
          {
            column: section.parent.name,
            expression: ownColumn(section.reference),
          },
        ]),
  ].map((v) => ({
    ...v,
    type: found(
      now.columns.find((c) => c.name === v.column),
      `column ${v.column} in ${now.name}`
    ).type,
    ...reads(v.expression),
  }))
  const order = given.order ?? []
  const read = new Set([
    ...values.flatMap((v) => (v.bare === undefined ? [...v.columns] : [])),
    ...joins.flatMap((j) =>
      j.on.flatMap((o) => [...reads(o.expression).columns])
    ),
    ...order.map((o) => o.column),
  ])

  const kept: GroupTable["kept"] = []
  const others: { column: CatalogColumn; use: DeferredColumn["use"] }[] = []
  for (const column of live.columns) {
    const takers = values.filter((v) => v.bare === column.name)
    // Ключ лишається тим самим об'єктом, на нього дивляться чужі посилання: коли
    // колонку ключа голою бере ще хтось, її дістає новий ключ
    const place = oldKey.columns.indexOf(column.name)
    const taker =
      takers.length === 1
        ? takers[0]
        : takers.find(
            (v) => place >= 0 && now.primaryKey?.columns[place] === v.column
          )
    if (
      taker !== undefined &&
      taker.type === column.type &&
      column.generated === undefined
    )
      kept.push({ from: column.name, to: taker.column })
    else
      others.push({
        column,
        use:
          takers.length > 0
            ? "taken"
            : read.has(column.name)
              ? "read"
              : "unused",
      })
  }

  const taken = new Set([...own.columns, ...now.columns.map((c) => c.name)])
  const deferred = others.map(({ column, use }): DeferredColumn => {
    const fact = found(
      p.columns.get(columnFactKey(live.schema, live.name, column.name)),
      `live column ${live.name}.${column.name}`
    )
    return {
      from: column.name,
      to: p.known.has(column.name)
        ? deferredName(column.name, taken)
        : column.name,
      type: fact.domainBase ?? column.type,
      ...(column.collation === undefined
        ? {}
        : { collation: column.collation }),
      use,
      releases: {
        ...(column.generated === undefined
          ? {}
          : { expression: column.generated.expression }),
        ...(column.identity === undefined
          ? {}
          : {
              identity: {
                ...column.identity,
                ...found(
                  fact.identity,
                  `sequence of ${live.name}.${column.name}`
                ),
              },
            }),
        ...(column.default === undefined ? {} : { default: column.default }),
        ...(fact.domainBase === undefined ? {} : { domain: column.type }),
        ...(column.notNull ? { notNull: true } : {}),
      },
    }
  })

  const position = new Map(now.columns.map((c, i) => [c.name, i]))
  const stays = new Set(kept.map((c) => c.to))
  const computed = [
    ...values,
    ...(section === undefined
      ? []
      : [
          {
            column: section.lineNumber.name,
            type: section.lineNumber.type,
            overRows: true as const,
            expression: lineNumberSql(
              found(
                values.find((v) => v.column === section.parent.name),
                `owner reference for ${live.name}`
              ).expression,
              [
                ...order.map(
                  (o) =>
                    `${ownColumn(o.column)} ${o.direction === "desc" ? "DESC" : "ASC"} NULLS LAST`
                ),
                ...oldKey.columns.map(ownColumn),
              ]
            ),
          },
        ]),
  ]
    .filter((v) => !stays.has(v.column))
    .sort((a, b) => position.get(a.column)! - position.get(b.column)!)
    .map(({ column, type, expression, ...rest }): ComputedColumn => ({
      column,
      type,
      expression,
      ...("overRows" in rest ? { overRows: true } : {}),
    }))
  // Наступне з'єднання читає рядок попереднього, тож обхід — з кінця
  const aliasesOf = new Map(
    values.map((v) => {
      const aliases = new Set(v.aliases)
      for (const j of [...joins].reverse())
        if (aliases.has(j.alias))
          for (const o of j.on)
            for (const a of reads(o.expression).aliases) aliases.add(a)
      return [v.column, aliases]
    })
  )

  const keyNow = oldKey.columns.map(
    (c) => kept.find((k) => k.from === c)?.to ?? ""
  )
  return {
    id: p.id,
    schema: live.schema,
    from: live.name,
    to: now.name,
    primaryKey: {
      from: oldKey.name,
      to:
        now.primaryKey !== undefined && sameList(keyNow, now.primaryKey.columns)
          ? now.primaryKey.name
          : null,
    },
    key: [...oldKey.columns],
    kept,
    deferred,
    computed,
    joins: joins.map((j) => ({
      ...j,
      readers: computed.flatMap((c) =>
        aliasesOf.get(c.column)?.has(j.alias) === true ? [c.column] : []
      ),
    })),
    ...(section?.scope === undefined ? {} : { ownerScope: section.scope }),
  }
}

/** Нові колонки, що тримають правило старої (спека промоції §8.1). */
export interface ColumnTakers {
  /** Беруть стару голою; першою — та, що лишається на місці. */
  bare: string[]
  /** Їхній вираз читає тільки цю колонку й нічого більше. */
  only: string[]
}

/** Відповідність кожної старої колонки групи; ключ — `columnFactKey`. */
export function columnTakers(
  move: GroupMove,
  sources: readonly CatalogTable[],
  parse: SqlParser
): Map<string, ColumnTakers> {
  const takers = new Map<string, ColumnTakers>()
  for (const t of move.tables) {
    const own = [...t.kept, ...t.deferred].map((c) => c.from)
    const of = new Map(
      own.map((c): [string, ColumnTakers] => [c, { bare: [], only: [] }])
    )
    for (const c of t.kept) of.get(c.from)!.bare.push(c.to)
    const joined = joinedColumns(t.joins, sources)
    for (const c of t.computed) {
      // Номер рядка залежить від інших рядків, а не від значення колонки
      if (c.overRows === true) continue
      const reads = expressionReads(
        c.expression,
        { name: t.from, columns: new Set(own) },
        joined,
        parse
      )
      const [single, ...rest] = reads.columns
      if (reads.bare !== undefined) of.get(reads.bare)!.bare.push(c.column)
      else if (
        single !== undefined &&
        rest.length === 0 &&
        reads.aliases.size === 0
      )
        of.get(single)!.only.push(c.column)
    }
    for (const [column, found] of of)
      takers.set(columnFactKey(t.schema, t.from, column), found)
  }
  return takers
}

/** Номер рахує платформа: порядок опису, `NULL` останній, далі ключ. */
const lineNumberSql = (parent: string, order: readonly string[]): string =>
  `pg_catalog.row_number() OVER (PARTITION BY ${wrapped(parent)} ORDER BY ${order.join(", ")})`

type GroupStep = Omit<PlanStep, "id">

/**
 * Налаштування кроку групи (спека промоції §7.2) — для раннера й для копії
 * плану. Запис лише обходить політики: закріплений `search_path` зламав би
 * вирази `CHECK` та індексів, що називають функції без схеми.
 */
export const groupStepSettings = (
  step: Pick<PlanStep, "data">
): readonly EngineSetting[] =>
  step.data === "compute"
    ? DATA_SETTINGS
    : step.data === "write"
      ? GROUP_WRITE_SETTINGS
      : []

const step = (
  sql: string,
  lockedTables: LockedTable[],
  over: Partial<GroupStep> = {}
): GroupStep => ({
  ...intentStep(sql, lockedTables),
  origin: "group",
  ...over,
})

/** Стара назва: раннер блокує таблиці до першого кроку. */
const lockOf = (t: Pick<GroupTable, "schema" | "from">): LockedTable => ({
  schema: t.schema,
  name: t.from,
})

export const fillTable = (n: number): string =>
  quoteIdent(`simetra_fill_${n + 1}`)

/** Таблиці групи, значення яких обчислює крок; номер — номер `fillTable`. */
export const writtenTables = (move: GroupMove): GroupTable[] =>
  move.tables.filter((t) => t.computed.length > 0)

/** Стара таблиця з рядками з'єднань, у старих назвах. */
export function rowsWithJoins(
  t: GroupTable,
  joined: readonly GroupJoin[]
): string {
  const joins = joined.map((j) => {
    const alias = quoteIdent(j.alias)
    const on = j.on.map(
      (o) =>
        `${alias}.${quoteIdent(o.column)} OPERATOR(pg_catalog.=) ${wrapped(o.expression)}`
    )
    // Немає рядка — значення `NULL`: такий рядок називає звірка, а не губить
    // з'єднання
    return ` LEFT JOIN ${qualified(j.schema, j.table)} AS ${alias} ON ${on.join(" AND ")}`
  })
  return `${qualified(t.schema, t.from)} AS ${quoteIdent(t.from)}${joins.join("")}`
}

/** Ключ з'єднання, якому не знайшлось рядка; решта рядків — `NULL`. */
export function missingJoin(j: GroupJoin): string {
  const values = j.on.map((o) => wrapped(o.expression))
  return `CASE WHEN ${[
    `${quoteIdent(j.alias)}.${quoteIdent(j.on[0]!.column)} IS NULL`,
    ...values.map((v) => `${v} IS NOT NULL`),
  ].join(" AND ")} THEN pg_catalog.jsonb_build_object(${j.on
    .map((o, i) => `${sqlLiteral(o.column)}, ${values[i]!}`)
    .join(", ")}) END`
}

/**
 * Колонка старого ключа для тимчасової таблиці. Домен там не лишається: колонка
 * його типу не дала б плану цей домен зняти.
 */
export function keyValue(t: GroupTable, column: string, alias: string): string {
  const value = `${alias}.${quoteIdent(column)}`
  const held = t.deferred.find((c) => c.from === column)
  return held?.releases.domain === undefined ? value : `${value}::${held.type}`
}

/**
 * Значення таблиці — у старих назвах: ключ `k<n>`, приведене `v<n>`, а для
 * звірки рядків (спека промоції §8.2) ще вираз у власному типі `r<n>`, ключ
 * з'єднання без рядка `j<n>` і `u` — значення, що не вміщаються: їх називає
 * лише обчислення по одному рядку, бо тут вираз падає.
 */
export const valuesSql = (t: GroupTable): string =>
  `SELECT ${[
    ...t.key.map(
      (c, i) => `${keyValue(t, c, quoteIdent(t.from))} AS k${i + 1}`
    ),
    ...t.computed.map((c, i) => `${castExpression(c)} AS v${i + 1}`),
    ...t.computed.flatMap((c, i) =>
      c.own === undefined
        ? []
        : [`${wrapped(c.expression)}::${c.own.type} AS r${i + 1}`]
    ),
    ...t.joins.map((j, i) => `${missingJoin(j)} AS j${i + 1}`),
    "NULL::pg_catalog.jsonb AS u",
  ].join(", ")} FROM ${rowsWithJoins(t, t.joins)}`

export const computeSql = (t: GroupTable, n: number): string =>
  `CREATE TEMP TABLE ${fillTable(n)} ON COMMIT DROP AS ${valuesSql(t)}`

/** Запис готових значень у нових назвах; рядок знаходить старий ключ. */
function writeSql(t: GroupTable, n: number): string {
  const sets = t.computed.map((c, i) => `${quoteIdent(c.column)} = d.v${i + 1}`)
  const scope = t.ownerScope
  if (scope !== undefined) {
    const { owner } = scope
    // Посилання, яке пише цей самий `UPDATE`, у рядку ще порожнє
    const written = t.computed.findIndex((c) => c.column === scope.parent)
    const parent =
      written < 0 ? `t.${quoteIdent(scope.parent)}` : `d.v${written + 1}`
    // Підзапит, а не з'єднання: рядок без власника зник би із запису разом з
    // рештою своїх значень
    sets.push(
      `${quoteIdent(scope.column)} = (SELECT o.${quoteIdent(owner.column)} FROM ${qualified(owner.schema, owner.table)} AS o WHERE o.${quoteIdent(owner.key)} OPERATOR(pg_catalog.=) ${parent})`
    )
  }
  const now = new Map([...t.kept, ...t.deferred].map((c) => [c.from, c.to]))
  const key = t.key.map(
    (c, i) => `t.${quoteIdent(now.get(c)!)} OPERATOR(pg_catalog.=) d.k${i + 1}`
  )
  return `UPDATE ${qualified(t.schema, t.to)} AS t SET ${sets.join(", ")} FROM pg_temp.${fillTable(n)} AS d WHERE ${key.join(" AND ")}`
}

/** Частини правила, однакові для кожного виду; рядок `RULES_SQL`. */
type RuleRow<K extends string, F> = {
  kind: K
  schema: string
  table: string
  name: string
  /** Лише зовнішній ключ: куди він веде. */
  toSchema: string | null
  toTable: string | null
  /** Чи стоїть зовнішній ключ або `USING INDEX` на первинному ключі. */
  onPrimaryKey: boolean | null
  facts: F
}

/** Чинне правило таблиці групи з фактами, за якими його судить §8.1. */
export type GroupRule =
  | RuleRow<"policy" | "replicaIdentity", null>
  | RuleRow<"trigger" | "rule", ReactionFacts>
  | RuleRow<"constraint", CheckFacts | KeyFacts>
  | RuleRow<"primaryKey" | "index", KeyFacts>
  | RuleRow<"foreignKey", ForeignKeyFacts>

/** Тригер чи правило перезапису. */
export interface ReactionFacts {
  definition: string
  /** `tgenabled` / `ev_enabled`: `D` — вимкнене. */
  enabled: "O" | "D" | "R" | "A"
}

export interface CheckFacts {
  type: "c"
  definition: string
  /** Кожна колонка, яку читає вираз; рядок цілим — усі колонки таблиці. */
  columns: string[]
  validated: boolean
}

/** Первинний ключ, унікальність, `EXCLUDE` чи окремий індекс (`i`). */
export interface KeyFacts {
  type: "p" | "u" | "x" | "i"
  definition: string
  /**
   * Кожна колонка, від якої індекс залежить: ключ, вираз, предикат, `INCLUDE`;
   * рядок цілим — усі колонки таблиці.
   */
  columns: string[]
  /** Ключові елементи за порядком; `column: null` — вираз. */
  keys: { column: string | null; opclass: string; collation: string | null }[]
  unique: boolean
  nullsNotDistinct: boolean
  predicate: string | null
  deferrable: boolean
  deferred: boolean
  valid: boolean
  ready: boolean
}

export interface ForeignKeyFacts {
  definition: string
  /** `from` — колонка таблиці ключа, `to` — таблиці, на яку він веде. */
  pairs: { from: string; to: string }[]
  /** `confmatchtype`: `s` — `SIMPLE`, `f` — `FULL`. */
  match: "s" | "f" | "p"
  /** `confupdtype` / `confdeltype`: `a`, `r`, `c`, `n`, `d`. */
  onUpdate: ForeignKeyAction
  onDelete: ForeignKeyAction
  deferrable: boolean
  deferred: boolean
  validated: boolean
}

/** `NO ACTION`, `RESTRICT`, `CASCADE`, `SET NULL`, `SET DEFAULT`. */
export type ForeignKeyAction = "a" | "r" | "c" | "n" | "d"

/**
 * Правила таблиць групи й ключі, що ведуть у неї. Індекс обмеження йде разом із
 * ним; `NOT NULL` — не звідси: його несе колонка. Один запит і для зняття, і для
 * суду: знятого правила, якого суд не бачив би, бути не може.
 *
 * Колонки, які читає вираз чи предикат індексу, — із залежностей: `indkey` їх не
 * називає. Рядок цілим (`f(t.*)`) залежності не лишає, тож його видно лише в
 * дереві виразу; `CHECK` несе його нулем у `conkey`.
 */
const RULES_SQL = `
WITH g AS (
  SELECT c.oid, n.nspname::text AS schema, c.relname::text AS "table"
  FROM pg_catalog.json_to_recordset($1::pg_catalog.json) AS x(schema text, name text)
  JOIN pg_catalog.pg_namespace n ON n.nspname = x.schema
  JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relname = x.name
), keys AS (
  SELECT g.schema, g."table", coalesce(k.conname, c.relname)::text AS name,
    coalesce(k.contype::text, 'i') AS type,
    pg_catalog.json_build_object(
      'type', coalesce(k.contype::text, 'i'),
      'definition', CASE WHEN k.oid IS NULL THEN pg_catalog.pg_get_indexdef(i.indexrelid)
        ELSE pg_catalog.pg_get_constraintdef(k.oid) END,
      'columns', (
        SELECT coalesce(pg_catalog.json_agg(a.attname ORDER BY a.attnum), '[]'::pg_catalog.json)
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = g.oid AND a.attnum > 0 AND NOT a.attisdropped
          AND (a.attnum = ANY (i.indkey::pg_catalog.int2[]) OR a.attnum = ANY (d.columns)
            OR pg_catalog.concat(i.indexprs, i.indpred) LIKE '%:varattno 0 %')),
      'keys', (
        SELECT pg_catalog.json_agg(pg_catalog.json_build_object(
          'column', a.attname,
          'opclass', pg_catalog.quote_ident(opn.nspname) || '.' || pg_catalog.quote_ident(op.opcname),
          'collation', pg_catalog.quote_ident(cn.nspname) || '.' || pg_catalog.quote_ident(co.collname)
        ) ORDER BY p.at)
        FROM pg_catalog.generate_series(0, i.indnkeyatts - 1) AS p(at)
        JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[p.at]
        JOIN pg_catalog.pg_namespace opn ON opn.oid = op.opcnamespace
        LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = g.oid AND a.attnum = i.indkey[p.at] AND a.attnum <> 0
        LEFT JOIN pg_catalog.pg_collation co ON co.oid = i.indcollation[p.at]
        LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace),
      'unique', i.indisunique,
      'nullsNotDistinct', i.indnullsnotdistinct,
      'predicate', pg_catalog.pg_get_expr(i.indpred, i.indrelid),
      'deferrable', coalesce(k.condeferrable, false),
      'deferred', coalesce(k.condeferred, false),
      'valid', i.indisvalid,
      'ready', i.indisready) AS facts
  FROM g JOIN pg_catalog.pg_index i ON i.indrelid = g.oid
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
  LEFT JOIN pg_catalog.pg_constraint k ON k.conindid = i.indexrelid AND k.contype IN ('p', 'u', 'x')
  CROSS JOIN LATERAL (
    SELECT pg_catalog.array_agg(d.refobjsubid) AS columns
    FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = i.indexrelid
      AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjid = g.oid) d
)
SELECT 'policy' AS kind, g.schema, g."table", p.polname::text AS name,
  NULL::text AS "toSchema", NULL::text AS "toTable", NULL::boolean AS "onPrimaryKey",
  NULL::pg_catalog.json AS facts
FROM g JOIN pg_catalog.pg_policy p ON p.polrelid = g.oid
UNION ALL
SELECT 'trigger', g.schema, g."table", t.tgname::text, NULL, NULL, NULL,
  pg_catalog.json_build_object(
    'definition', pg_catalog.pg_get_triggerdef(t.oid), 'enabled', t.tgenabled)
FROM g JOIN pg_catalog.pg_trigger t ON t.tgrelid = g.oid AND NOT t.tgisinternal
UNION ALL
SELECT 'rule', g.schema, g."table", r.rulename::text, NULL, NULL, NULL,
  pg_catalog.json_build_object(
    'definition', pg_catalog.pg_get_ruledef(r.oid), 'enabled', r.ev_enabled)
FROM g JOIN pg_catalog.pg_rewrite r ON r.ev_class = g.oid
UNION ALL
SELECT 'constraint', g.schema, g."table", k.conname::text, NULL, NULL, NULL,
  pg_catalog.json_build_object(
    'type', k.contype,
    'definition', pg_catalog.pg_get_constraintdef(k.oid),
    'columns', (
      SELECT coalesce(pg_catalog.json_agg(a.attname ORDER BY a.attnum), '[]'::pg_catalog.json)
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = g.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND (a.attnum = ANY (k.conkey) OR 0 = ANY (k.conkey))),
    'validated', k.convalidated)
FROM g JOIN pg_catalog.pg_constraint k ON k.conrelid = g.oid AND k.contype = 'c'
UNION ALL
SELECT CASE keys.type WHEN 'p' THEN 'primaryKey' WHEN 'i' THEN 'index' ELSE 'constraint' END,
  keys.schema, keys."table", keys.name, NULL, NULL, NULL, keys.facts
FROM keys
UNION ALL
SELECT 'replicaIdentity', g.schema, g."table", c.relreplident::text, NULL, NULL, i.indisprimary, NULL
FROM g JOIN pg_catalog.pg_class c ON c.oid = g.oid AND c.relreplident <> 'd'
LEFT JOIN pg_catalog.pg_index i ON i.indrelid = g.oid AND i.indisreplident
UNION ALL
SELECT 'foreignKey', n.nspname::text, c.relname::text, k.conname::text,
  rn.nspname::text, r.relname::text, i.indisprimary,
  pg_catalog.json_build_object(
    'definition', pg_catalog.pg_get_constraintdef(k.oid),
    'pairs', (
      SELECT pg_catalog.json_agg(
        pg_catalog.json_build_object('from', f.attname, 'to', t.attname) ORDER BY p.at)
      FROM pg_catalog.generate_subscripts(k.conkey, 1) AS p(at)
      JOIN pg_catalog.pg_attribute f ON f.attrelid = k.conrelid AND f.attnum = k.conkey[p.at]
      JOIN pg_catalog.pg_attribute t ON t.attrelid = k.confrelid AND t.attnum = k.confkey[p.at]),
    'match', k.confmatchtype, 'onUpdate', k.confupdtype, 'onDelete', k.confdeltype,
    'deferrable', k.condeferrable, 'deferred', k.condeferred, 'validated', k.convalidated)
FROM pg_catalog.pg_constraint k
JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN pg_catalog.pg_class r ON r.oid = k.confrelid
JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
JOIN pg_catalog.pg_index i ON i.indexrelid = k.conindid
WHERE k.contype = 'f'
  -- Ключ партиції знімається разом із ключем її таблиці, сам — ніколи
  AND k.conparentid = 0
  AND (k.conrelid IN (SELECT oid FROM g) OR k.confrelid IN (SELECT oid FROM g))
`

/**
 * Правила таблиць за їхніми назвами — на цілі, копії й бажаній тіні. Викликач
 * ставить `DATA_SETTINGS`: під ними визначення називає кожен об'єкт зі схемою, а
 * дати й проміжки в літералах друкує однаково в кожній базі.
 */
export const readGroupRules = (
  tx: ApplyTransaction,
  tables: readonly { schema: string; name: string }[]
): Promise<GroupRule[]> =>
  tx.query<GroupRule>(RULES_SQL, [
    JSON.stringify(tables.map((t) => ({ schema: t.schema, name: t.name }))),
  ])

/**
 * Зовнішні ключі всієї групи йдуть раніше за унікальності, на яких вони
 * стоять: тому цикл посилань порядку таблиць не вимагає.
 */
const DROP_ORDER: Record<
  Exclude<GroupRule["kind"], "replicaIdentity" | "primaryKey">,
  number
> = {
  policy: 0,
  trigger: 0,
  rule: 0,
  foreignKey: 1,
  constraint: 2,
  index: 2,
}
const PRIMARY_KEY_ORDER = 3

/** Крок 2 (спека промоції §5): старі правила — з каталогу живої цілі. */
function dropSteps(
  rules: readonly GroupRule[],
  tables: readonly GroupTable[]
): GroupStep[] {
  const inGroup = new Map(tables.map((t) => [tableKey(t.schema, t.from), t]))
  const drops: {
    order: number
    table: LockedTable
    name: string
    step: GroupStep
  }[] = []
  for (const r of rules) {
    const { kind } = r
    // Долю первинного ключа знає `GroupMove`
    if (kind === "replicaIdentity" || kind === "primaryKey") continue
    const table = { schema: r.schema, name: r.table }
    const at = qualified(r.schema, r.table)
    const name = quoteIdent(r.name)
    const add = (sql: string, locked: LockedTable[] = [table]) =>
      drops.push({
        order: DROP_ORDER[kind],
        table,
        name: r.name,
        step: step(sql, locked),
      })
    switch (kind) {
      case "policy":
        add(`DROP POLICY ${name} ON ${at}`)
        break
      case "trigger":
        add(`DROP TRIGGER ${name} ON ${at}`)
        break
      case "rule":
        add(`DROP RULE ${name} ON ${at}`)
        break
      case "index":
        add(`DROP INDEX ${qualified(r.schema, r.name)}`)
        break
      case "constraint":
        add(`ALTER TABLE ${at} DROP CONSTRAINT ${name}`)
        break
      case "foreignKey": {
        const to = { schema: r.toSchema!, name: r.toTable! }
        const target = inGroup.get(tableKey(to.schema, to.name))
        // Ключ ззовні на первинний ключ, який лишається, лишається й сам
        if (
          !inGroup.has(tableKey(r.schema, r.table)) &&
          r.onPrimaryKey === true &&
          target?.primaryKey.to !== null
        )
          break
        // Зняття ключа займає обидві таблиці
        add(
          `ALTER TABLE ${at} DROP CONSTRAINT ${name}`,
          tableKey(to.schema, to.name) === tableKey(r.schema, r.table)
            ? [table]
            : [table, to]
        )
        break
      }
    }
  }
  for (const t of tables)
    if (t.primaryKey.to === null)
      drops.push({
        order: PRIMARY_KEY_ORDER,
        table: lockOf(t),
        name: t.primaryKey.from,
        step: step(
          `ALTER TABLE ${qualified(t.schema, t.from)} DROP CONSTRAINT ${quoteIdent(t.primaryKey.from)}`,
          [lockOf(t)]
        ),
      })
  return drops
    .sort(
      (a, b) =>
        a.order - b.order ||
        byCodeUnit(a.table.schema, b.table.schema) ||
        byCodeUnit(a.table.name, b.table.name) ||
        byCodeUnit(a.name, b.name) ||
        byCodeUnit(a.step.sql, b.step.sql)
    )
    .map((d) => d.step)
}

/**
 * Канонічні назви таблиць і первинних ключів. Індекс ключа живе в тому самому
 * просторі назв схеми, що й таблиця, тож порядок — один на обидва види.
 */
function relationRenames(tables: readonly GroupTable[]): GroupStep[] {
  const steps: GroupStep[] = []
  for (const schema of new Set(tables.map((t) => t.schema))) {
    const own = tables.filter((t) => t.schema === schema)
    const renames = [
      ...own.map((t) => ({ from: t.from, to: t.to, key: false, table: t })),
      ...own.flatMap((t) =>
        t.primaryKey.to === null
          ? []
          : [
              {
                from: t.primaryKey.from,
                to: t.primaryKey.to,
                key: true,
                table: t,
              },
            ]
      ),
    ]
    const named = new Map(own.map((t) => [t, t.from]))
    for (const r of ordered(
      renames,
      temporaryNames(new Set(renames.flatMap((x) => [x.from, x.to])))
    )) {
      const { table, key } = r.of
      const at = qualified(schema, named.get(table)!)
      steps.push(
        step(
          `ALTER TABLE ${at} RENAME ${key ? `CONSTRAINT ${quoteIdent(r.from)} ` : ""}TO ${quoteIdent(r.to)}`,
          [lockOf(table)]
        )
      )
      if (!key) named.set(table, r.to)
    }
  }
  return steps
}

/** Назви колонок таблиці; відкладена звільняє своє ім'я й усе, що тримала. */
function columnSteps(t: GroupTable): GroupStep[] {
  const at = qualified(t.schema, t.to)
  const columns = [...t.deferred, ...t.kept]
  const names = new Set([
    ...columns.flatMap((c) => [c.from, c.to]),
    ...addedColumns(t).map((c) => c.column),
  ])
  return [
    ...ordered(columns, temporaryNames(names)).map((r) =>
      step(
        `ALTER TABLE ${at} RENAME COLUMN ${quoteIdent(r.from)} TO ${quoteIdent(r.to)}`,
        [lockOf(t)]
      )
    ),
    ...RELEASES.flatMap((release) => {
      const actions = t.deferred
        .filter((c) => c.releases[release] !== undefined)
        .map(
          (c) => `ALTER COLUMN ${quoteIdent(c.to)} ${releaseSql(c, release)}`
        )
      // Тип із модифікатором Postgres міняє переписуванням таблиці: одним
      // оператором на всі колонки воно одне
      if (release === "domain")
        return actions.length === 0
          ? []
          : [
              step(`ALTER TABLE ${at} ${actions.join(", ")}`, [lockOf(t)], {
                class: "tableRewrite",
                rewriteRisk: true,
              }),
            ]
      return actions.map((a) => step(`ALTER TABLE ${at} ${a}`, [lockOf(t)]))
    }),
  ]
}

/** Колонки, які група додає порожніми й сама ж наповнює. */
const addedColumns = (t: GroupTable): { column: string; type: string }[] => [
  ...t.computed,
  ...(t.ownerScope === undefined ? [] : [t.ownerScope]),
]

/**
 * Кроки групи (спека промоції §5, кроки 1–5) у порядку виконання. Усі таблиці —
 * у старих назвах замків. `rules` — `readGroupRules` живої цілі.
 */
export function groupMoveSteps(
  rules: readonly GroupRule[],
  move: GroupMove
): Omit<PlanStep, "id">[] {
  const { tables } = move
  const inGroup = new Set(tables.map((t) => tableKey(t.schema, t.from)))
  const written = writtenTables(move)
  // `d` — типова форма: у переліку правил її немає
  const identity = new Map(
    rules
      .filter((r) => r.kind === "replicaIdentity")
      .map((r) => [tableKey(r.schema, r.table), r])
  )
  const identityOf = (t: GroupTable) => identity.get(tableKey(t.schema, t.from))
  // Без первинного ключа опублікована таблиця відхиляє `UPDATE`, а новий ключ
  // двигун ставить лише після запису. `FULL` і `NOTHING` — вибір застосунку
  const identified = written.filter(
    (t) =>
      t.primaryKey.to === null &&
      !["f", "n"].includes(identityOf(t)?.name ?? "d")
  )
  // Знятий індекс лишив би `USING INDEX` без індексу: ключа база не взяла б
  const unindexed = tables.filter((t) => {
    const own = identityOf(t)
    return (
      own?.name === "i" &&
      !(own.onPrimaryKey === true && t.primaryKey.to !== null)
    )
  })
  const replicaIdentity = (mode: "FULL" | "DEFAULT") =>
    identified.map((t) =>
      step(
        `ALTER TABLE ${qualified(t.schema, t.to)} REPLICA IDENTITY ${mode}`,
        [lockOf(t)]
      )
    )
  return [
    ...written.map((t, n) => {
      const sources = new Map(
        t.joins
          .map((j) => ({ schema: j.schema, name: j.table }))
          .map((s) => [tableKey(s.schema, s.name), s] as const)
          .filter(([key]) => !inGroup.has(key))
      )
      // Паралельний запис у джерело дав би рядку чуже значення до `COMMIT`
      return step(computeSql(t, n), [...sources.values()], {
        class: "dataStep",
        lockClass: "share",
        data: "compute",
      })
    }),
    ...dropSteps(rules, tables),
    ...unindexed.map((t) =>
      step(
        `ALTER TABLE ${qualified(t.schema, t.from)} REPLICA IDENTITY DEFAULT`,
        [lockOf(t)]
      )
    ),
    ...relationRenames(tables),
    ...tables.flatMap(columnSteps),
    ...tables.flatMap((t) =>
      addedColumns(t).map((c) =>
        step(
          `ALTER TABLE ${qualified(t.schema, t.to)} ADD COLUMN ${quoteIdent(c.column)} ${c.type}`,
          [lockOf(t)]
        )
      )
    ),
    ...replicaIdentity("FULL"),
    ...written.map((t, n) =>
      step(writeSql(t, n), [lockOf(t)], { class: "dataStep", data: "write" })
    ),
    // Наступна DDL таблиці впала б на відкладених подіях запису
    ...(written.length === 0
      ? []
      : [step("SET CONSTRAINTS ALL IMMEDIATE", [], { lockClass: "none" })]),
    ...replicaIdentity("DEFAULT"),
  ]
}
