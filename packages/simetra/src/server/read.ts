import {
  INTEGER_TEXT,
  UUID_TEXT,
  isTextEncodedType,
  LIMIT_REASONS,
  KNOWN_MARKER,
  ORDER_BY_MAX,
  READ_LIMITS,
  READ_COUNT_CAP,
  TABULAR_LINES_MAX,
  attributeGroupable,
  attributeSummable,
  columnsOf,
  conditionLeaves,
  isPlainObject,
  jsonbBuildObject,
  knownFormAllowed,
  knownSchema,
  metadataRefSchema,
  nullsAgainstIndex,
  nullsFirstOf,
  readQuerySchema,
  readQuerySchemaOf,
  registerSource,
  reportGroupKey,
  SOURCE_PARAMETER_UNKNOWN,
  decodeCells,
  decodeGroup,
  decodeValues,
  fieldOrderRefusal,
  type BaseCastType,
  type CommandError,
  type ErrorPathKind,
  type Filter,
  type FilterCondition,
  type KnownMarker,
  type KnownVersions,
  type ObjectFilter,
  type OrderBy,
  type ReadCells,
  type ReadGroup,
  type ReadGroups,
  type ReadLimits,
  type ReadPartValue,
  type ReadQuery,
  type ReadRows,
  type RegisterReadQuery,
  type ReportPeriodStep,
  type ServerReadQuery,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
  type RuntimeSection,
  type WireReadGroup,
  PAIR_LABEL_COLLATION,
  virtualTableSource,
  type VirtualTableSourceColumn,
} from "simetra/model"
import type { z } from "zod"
import {
  decodeReadRow,
  decodeReadRowOrMarker,
  decodeSafeInteger,
  linesWire,
  parse,
} from "./decode"
import { isRegister, withObject, type ReadTarget } from "./errors"
import {
  hiddenColumn,
  levelRows,
  documentOrder,
  documentPlaceText,
  periodStart,
  shortThrough,
  type LevelRows,
  type LevelsClosing,
  type LevelsFold,
  type LevelsRecorder,
  type LevelsThrough,
} from "./read-balance"
import {
  filterWhereNull,
  renderFilter,
  topLevelParentEq,
  orderExpression,
  type Bind,
  type FilterColumn,
} from "./read-filter"

import {
  FOREIGN_FIELDS,
  foreignColumns,
  type ForeignColumns,
  type ForeignPlan,
  type ReadRole,
} from "./read-foreign"

const KEY_CAST: BaseCastType = "uuid"
const VERSION_CAST: BaseCastType = "bigint"

/** An identifier quoted for SQL text. */
export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`
/** A string literal quoted for SQL text. */
export const literal = (text: string) => `'${text.replaceAll("'", "''")}'`
/** A `text[]` parameter: the port passes parameters as text only. */
// Кожен елемент у лапках, щоб кома чи дужка в імені не розірвали його; `NULL` без
// лапок — порожній елемент, а не текст.
export const textArray = (values: readonly (string | null)[]): string =>
  `{${values.map((v) => (v === null ? "NULL" : `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`)).join(",")}}`
/** The SQL text of a moment: fixed-width UTC with microseconds, as `normalDateTime`. */
// Текст не залежить від поясу й `DateStyle` сесії. Функції — зі схемою: точніше
// за типами перевантаження в `public` інакше підмінило б відповідь.
export const utcText = (moment: string) =>
  `pg_catalog.to_char(${moment} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

/** A statement of a read: catalog identifiers and bound parameters only. */
export interface ReadStatement {
  text: string
  params: (string | null)[]
}

/**
 * A list or card statement with `known`, in parts
 * (`docs/architecture/data-read.md` «Умовне читання й епоха версій»): whether
 * its rows may be markers depends on the epoch of the database, known only
 * inside the transaction, so {@link renderKnown} joins the parts at run time.
 */
export interface KnownStatement {
  /** Projection of a full row and of a marker of a row the client holds. */
  row: string
  marker: string
  /** Cells of a row, beside either projection; only with fields through references. */
  cells?: string
  /** The read table with its alias `t` and its joins, its key and version columns. */
  from: string
  key: string
  version: string
  /** `WHERE`, order and limit after `FROM`. */
  tail: string
  params: (string | null)[]
}

/**
 * The checked plan of one read: its statement — in parts when the read has
 * `known` — and how its rows become the result. `readRows` і `ctx.read`
 * виконують той самий план — двері читання не розходяться формою.
 */
export type ReadPlan = ReadPlanResult &
  (
    | { statement: ReadStatement; known?: undefined }
    | { statement: KnownStatement; known: KnownVersions }
  )

interface ReadPlanResult {
  /**
   * `rows` — a `row` text column per row, a card also `tabular`, a list with
   * fields through references also `cells`; `lines` — at
   * most one row with `tabular` and `owner_version`; `count` — one row with `n`;
   * `groups` — a row per group: `key` and `sum` text columns and `n`.
   */
  result: "rows" | "lines" | "count" | "groups"
  /** How the rows of a groups form become groups. */
  groups?: GroupsShape
  /** Sections the `tabular` column carries, keyed by their table name. */
  sections?: RuntimeSection[]
  /** A count of one owner's lines: not capped. */
  uncapped?: true
  /** Targets read after the first statement by the ids its rows reference. */
  include?: IncludeStep[]
  /**
   * Columns of a register source: its `rows` decode by `decodeValues`, not
   * by the decoder of an object row.
   */
  columns?: readonly RuntimeAttribute[]
  /** The fields through references whose cells stand beside the rows. */
  foreign?: ForeignPlan
  /** A read of `values` by `keys`: neither an order nor a condition. */
  isByKeys?: true
  /** The same page in passes; only for a caller with one snapshot. */
  passes?: PagePasses
}

/**
 * A list page with NULL on the side the index does not give, as passes over the
 * ordinary index (`docs/architecture/data-read.md` «Запит читання»): the rows
 * with a value and the rows without one, in the order of the page. A pass that
 * can hold no row is absent.
 */
export interface PagePasses {
  /** The limit of the page; a later pass reads what the earlier left of it. */
  limit: number
  plans: readonly ((limit: number) => ReadPlan)[]
}

/** One `include` target: the attributes whose ids its statement reads. */
export interface IncludeStep {
  target: RuntimeObject
  /** Logical names of the `Ref` attributes of the read object. */
  attributes: string[]
}

export const tableOf = (owner: { table: { schema: string; name: string } }) =>
  `${ident(owner.table.schema)}.${ident(owner.table.name)}`

/**
 * Пара `'<колонка>', <alias>."<колонка>"` проєкції, з текстовим приведенням
 * (ADR-0065).
 */
const pairOf = (column: string, cast?: string, alias = "t") =>
  `${literal(column)}, ${alias}.${ident(column)}${cast === undefined ? "" : `::${cast}`}`

const textCast = (attribute: RuntimeAttribute) =>
  !isTextEncodedType(attribute.pgType)
    ? undefined
    : attribute.array === true
      ? "text[]"
      : "text"

/**
 * Пари колонок реквізитів: пара — дві колонки; ліниві — лише з `withLazy`
 * (картка їх віддає, список — ні).
 */
export function attributePairs(
  attributes: readonly RuntimeAttribute[],
  alias: string,
  withLazy = false
): string[] {
  return attributes.flatMap((attribute) => {
    if (attribute.load === "lazy" && !withLazy) return []
    const column = pairOf(attribute.column, textCast(attribute), alias)
    return attribute.pair === undefined
      ? [column]
      : [pairOf(attribute.pair.typeColumn, undefined, alias), column]
  })
}

/**
 * Рядок картки — та сама форма, що й результат ядра (колонки моделі без
 * нормалізованих колонок пошуку, `numeric`/`bigint` текстом, ADR-0065), тож
 * декодує його той самий декодер шапки. Картка віддає й ліниві колонки. Перелік
 * явний: запасний шлях іде під роллю команд, якій видно й колонку поза моделлю,
 * а роль користувача на цілий рядок права може не мати.
 */
function cardProjection(object: RuntimeObject): string {
  return objectProjection(object, true)
}

/**
 * Рядок списку — явний перелік звичайних колонок
 * (`docs/architecture/data-read.md` «Запит читання»): ні `to_jsonb(t)`, що
 * розпакував би з TOAST ліниві тіла, ні лінивої колонки з текстовим
 * приведенням. Ключі ті самі, що в картки, тож декодер один.
 */
function listProjection(object: RuntimeObject): string {
  return objectProjection(object, false)
}

const objectProjection = (object: RuntimeObject, withLazy: boolean) =>
  `${jsonbBuildObject([
    pairOf(object.key),
    pairOf(object.versionColumn),
    ...attributePairs(object.attributes, "t", withLazy),
  ])}::text`

// Позиція в `known` від нуля: `WITH ORDINALITY` рахує від одиниці.
const KNOWN_POSITION = "simetra_known.simetra_known_position - 1"

/**
 * Маркер незмінного рядка (читання даних «Умовне читання й епоха версій»):
 * позиція в `known`, а в об'єкта з копіями чи з `include` — `{ $known, <колонки
 * copy>, <колонки посилань include> }` з тими самими приведеннями, що в рядку:
 * копія змінюється без версії, тож клієнт не може її тримати. Ключа в
 * частковому маркері немає — цим його й відрізняє декодер. `undefined` —
 * колонка копії зветься `$known` і затерла б позицію: тоді читання повне.
 */
function markerProjection(
  object: RuntimeObject,
  card: boolean,
  includes: readonly string[]
): string | undefined {
  // З `include` у маркері йдуть і колонки посилань: id цілей оператор
  // `include` бере з маркерних рядків, а клієнт іншого джерела не має.
  const copies = object.attributes.filter(
    (a) => a.copy === true || includes.includes(a.name)
  )
  if (
    copies.some(
      (a) => a.column === KNOWN_MARKER || a.pair?.typeColumn === KNOWN_MARKER
    )
  ) {
    return undefined
  }
  const pairs = attributePairs(copies, "t", card)
  return pairs.length === 0 && includes.length === 0
    ? `(${KNOWN_POSITION})::text`
    : `${jsonbBuildObject([`${literal(KNOWN_MARKER)}, ${KNOWN_POSITION}`, ...pairs])}::text`
}

/** Рядок ТЧ — той самий явний перелік; реквізити ТЧ лінивими не бувають. */
function lineProjection(section: RuntimeSection, alias: string): string {
  return jsonbBuildObject([
    pairOf(section.key, undefined, alias),
    pairOf(section.parent, undefined, alias),
    pairOf(section.lineNumber, undefined, alias),
    ...attributePairs(section.attributes, alias),
  ])
}

/**
 * Колонки FK рядка ТЧ на власника й колонки власника, на які вони
 * посилаються; схема каталогу гарантує, що FK є і має `references`.
 */
function parentKeyOf(section: RuntimeSection): [string, string][] {
  const fk = section.constraints.find(
    (c) => c.name === section.parentConstraint
  )
  return (fk?.columns ?? []).map((column, i) => [column, fk!.references![i]!])
}

/**
 * Корельований підзапит рядків однієї ТЧ власника `t`: межа
 * `TABULAR_LINES_MAX + 1` усередині, тож зайвий рядок каже, що межу перейдено.
 * Кореляція — за всіма колонками FK: для складеного FK скоупу інакше не
 * працює похідний індекс `(org_id, parent_id)`.
 */
function linesOf(section: RuntimeSection, limit: string): string {
  const line = ident(section.lineNumber)
  const key = ident(section.key)
  const correlated = parentKeyOf(section)
    .map(([column, target]) => `s.${ident(column)} = t.${ident(target)}`)
    .join(" AND ")
  // Лише колонки моделі: `SELECT *` вимагав би права й на колонку поза нею.
  const columns = [
    section.key,
    section.parent,
    section.lineNumber,
    ...section.attributes.flatMap((a) =>
      a.pair === undefined ? [a.column] : [a.pair.typeColumn, a.column]
    ),
  ]
  return (
    `(SELECT coalesce(jsonb_agg(${lineProjection(section, "l")} ORDER BY l.${line}, l.${key}), '[]')` +
    ` FROM (SELECT ${columns.map((c) => `s.${ident(c)}`).join(", ")} FROM ${tableOf(section)} s WHERE ${correlated}` +
    ` ORDER BY s.${line}, s.${key} LIMIT ${limit}) l)`
  )
}

/**
 * Колонка `tabular` — ТЧ за ім'ям таблиці — окремо від рядка шапки: колонка
 * власника з ім'ям `tabular` її не затирає. Власник і його ТЧ — один
 * оператор, тобто один знімок (читання даних «Запит читання»).
 */
const tabularColumn = (sections: readonly RuntimeSection[], limit: string) =>
  `${jsonbBuildObject(sections.map((s) => `${literal(s.table.name)}, ${linesOf(s, limit)}`))}::text AS tabular`

/**
 * Колонки, які запит може назвати: реквізити, ключ і версія об'єкта — лише з
 * каталогу. Тип приведення — без модифікатора: `$n::character varying(10)`
 * обрізав би значення фільтра й знайшов би рядок з іншим значенням.
 */
function objectColumns(object: RuntimeObject): Map<string, FilterColumn> {
  const columns = attributeColumns(object.attributes)
  columns.set(object.keyName, platformColumn(object.keyName, object.key, "Key"))
  columns.set(
    object.versionName,
    platformColumn(object.versionName, object.versionColumn, "Version")
  )
  return columns
}

/** Колонки ТЧ як цілі списку: власник, номер рядка, ключ і реквізити ТЧ. */
function sectionColumns(section: RuntimeSection): Map<string, FilterColumn> {
  const columns = attributeColumns(section.attributes)
  columns.set(
    section.keyName,
    platformColumn(section.keyName, section.key, "Key")
  )
  columns.set(
    section.parentName,
    platformColumn(section.parentName, section.parent, "Parent")
  )
  columns.set(
    section.lineNumberName,
    platformColumn(section.lineNumberName, section.lineNumber, "LineNumber")
  )
  return columns
}

// Ключ, власник, версія й номер рядка в каталозі без `castType`: їхній тип
// задає платформа.
const PLATFORM_CAST: Record<
  "Key" | "Parent" | "Version" | "LineNumber",
  BaseCastType
> = {
  Key: KEY_CAST,
  Parent: KEY_CAST,
  Version: VERSION_CAST,
  LineNumber: "integer",
}

const platformColumn = (
  name: string,
  column: string,
  type: keyof typeof PLATFORM_CAST
): FilterColumn => ({
  name,
  column,
  castType: PLATFORM_CAST[type],
  type,
})

function attributeColumns(
  attributes: readonly RuntimeAttribute[]
): Map<string, FilterColumn> {
  return new Map(
    attributes.map((attribute) => [
      attribute.name,
      {
        name: attribute.name,
        column: attribute.column,
        castType: attribute.castType,
        type: attribute.type,
        attribute,
      },
    ])
  )
}

const invalid = (
  path: string,
  pathKind: ErrorPathKind,
  reason?: string
): { error: CommandError } => ({
  error: {
    code: "command.invalid",
    path,
    pathKind,
    ...(reason === undefined ? {} : { reason }),
  },
})

/** Один вираз `ORDER BY`. */
interface OrderTerm {
  sql: string
  /** Напрям і місце порожніх. */
  suffix: string
  /** Колонка, яку вираз бере як є; немає — вираз рахують (місце перерахування). */
  column?: string
}

const orderText = (terms: readonly OrderTerm[]) =>
  terms.map(({ sql, suffix }) => sql + suffix).join(", ")

/** Ключ цілі сортування: останній і обов'язковий терм (В4). */
interface OrderKey {
  name: string
  column: string
}

/**
 * `ORDER BY` сторінки: реквізити запиту (без них — типовий порядок форми),
 * потім ключ (В4) — порядок сталий, і keyset-умові фільтра є на що
 * спертися. Без явного `COLLATE`. Ключ не останнім і понад
 * `ORDER_BY_MAX` реквізитів відхиляє будівник, а не схема: ім'я ключа знає
 * лише каталог. Кожен член — з аліасом `t`: голе ім'я в `ORDER BY` Postgres
 * спершу шукає серед вихідних колонок, і колонка `row` списку чи `r`
 * сторінки ТЧ сортувала б за текстом jsonb, а `LIMIT` брав би чужу сторінку.
 */
function orderClause(
  key: OrderKey,
  columns: ReadonlyMap<string, FilterColumn>,
  orderBy: OrderBy | undefined,
  bind: Bind,
  defaults: readonly string[] = []
): { terms: OrderTerm[] } | { error: CommandError } {
  const entries = orderBy ?? []
  const keyAt = entries.findIndex((e) => e.attribute === key.name)
  if (keyAt !== -1 && keyAt !== entries.length - 1) {
    return invalid(`orderBy.${keyAt}`, "structural")
  }
  if (entries.length - (keyAt === -1 ? 0 : 1) > ORDER_BY_MAX) {
    return invalid("orderBy", "structural")
  }
  const own = (column: string): OrderTerm => ({
    ...{ sql: `t.${ident(column)}`, suffix: "", column },
  })
  const terms = orderBy === undefined ? defaults.map(own) : []
  for (const [i, entry] of entries.entries()) {
    const term = orderTerm(columns, entry, i, bind)
    if ("error" in term) return term
    terms.push(...term.terms)
  }
  if (keyAt === -1) terms.push(own(key.column))
  return { terms }
}

/**
 * Один член `orderBy`: колонка цілі, що сортується, з напрямом і `NULLS`.
 * Спільний для порядку об'єкта й джерела регістра — правила колонки одні.
 * «Немає доступу» чужого поля стоїть за порожніми, далі від значень: так само
 * його ставить курсор (`keysetFilter` T0).
 */
function orderTerm(
  columns: ReadonlyMap<string, FilterColumn>,
  entry: OrderBy[number],
  i: number,
  bind: Bind
): { column: FilterColumn; terms: OrderTerm[] } | { error: CommandError } {
  const column = columns.get(entry.attribute)
  const path = `orderBy.${i}.attribute`
  if (column === undefined) return invalid(path, "structural")
  // Списочна форма лінивої колонки не має.
  if (column.attribute?.load === "lazy") {
    return invalid(path, "structural", "lazy")
  }
  const refusal = fieldOrderRefusal(column.attribute ?? column)
  if (refusal !== undefined) return invalid(path, "structural", refusal)
  const direction = entry.direction === "desc" ? " DESC" : ""
  const sql = orderExpression(column, bind)
  const taken =
    column.attribute?.enumValues === undefined ? { column: column.column } : {}
  if (column.hidden !== undefined) {
    const isFirst = nullsFirstOf(entry)
    const flag = `${column.from ?? "t"}.${ident(column.hidden)}`
    return {
      column,
      terms: [
        { sql: flag, suffix: isFirst ? " DESC" : "", column: column.hidden },
        {
          ...{ sql, ...taken },
          suffix: `${direction} NULLS ${isFirst ? "FIRST" : "LAST"}`,
        },
      ],
    }
  }
  // Обов'язкове поле порожнім не буває, а `DESC NULLS LAST` його індекс не дає:
  // база сортувала б увесь скоуп.
  const nulls =
    entry.nulls === undefined || column.attribute?.notNull === true
      ? ""
      : ` NULLS ${entry.nulls.toUpperCase()}`
  return {
    column,
    terms: [{ ...{ sql, ...taken }, suffix: `${direction}${nulls}` }],
  }
}

/**
 * `ORDER BY` джерела регістра (`docs/architecture/registers.md`): члени `orderBy`, потім кожна колонка
 * ключа джерела, якої запит ще не назвав, за зростанням. Ключ складений, тож
 * його колонку запит може назвати будь-де; без ключової колонки членів — не
 * понад `ORDER_BY_MAX`, як реквізитів об'єкта. Ключ — фізичні колонки, тож
 * збіг — за колонкою члена. Порожній ключ дає щонайбільше один рядок: без
 * `orderBy` порядку немає.
 */
function sourceOrder(
  key: readonly string[],
  columns: ReadonlyMap<string, FilterColumn>,
  orderBy: OrderBy | undefined,
  bind: Bind
): { sql: string } | { error: CommandError } {
  const terms: string[] = []
  const named = new Set<string>()
  let others = 0
  for (const [i, entry] of (orderBy ?? []).entries()) {
    const term = orderTerm(columns, entry, i, bind)
    if ("error" in term) return term
    terms.push(orderText(term.terms))
    // Невідомі каталогу мітки стоять на одному місці: порядок між ними дає лише
    // сама колонка ключа.
    if (term.column.attribute?.enumValues === undefined)
      named.add(term.column.column)
    if (!key.includes(term.column.column)) others++
  }
  if (others > ORDER_BY_MAX) return invalid("orderBy", "structural")
  for (const column of key) {
    if (!named.has(column)) terms.push(`t.${ident(column)}`)
  }
  return { sql: terms.length === 0 ? "" : ` ORDER BY ${terms.join(", ")}` }
}

/**
 * Кроки `include`: реквізит — одноцільовий `Ref` з ціллю в каталозі;
 * реквізити з тією самою ціллю діляться одним оператором. Лінивий `Ref` у
 * списку — відмова (В11): колонки немає в проєкції, тож `included` мовчки
 * був би порожнім.
 */
function includeSteps(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  names: readonly string[],
  list: boolean
): IncludeStep[] | { error: CommandError } {
  const steps: IncludeStep[] = []
  for (const [i, name] of names.entries()) {
    const path = `include.${i}`
    const attribute = object.attributes.find((a) => a.name === name)
    if (attribute?.ref === undefined) return invalid(path, "structural")
    const targetId = attribute.ref.object
    const target = catalog.objects.find((o) => o.id === targetId)
    if (target === undefined) return invalid(path, "structural")
    if (list && attribute.load === "lazy")
      return invalid(path, "structural", "lazy")
    const step = steps.find((s) => s.target === target)
    if (step === undefined) steps.push({ target, attributes: [name] })
    else step.attributes.push(name)
  }
  return steps
}

/**
 * Builds the plan of a read form (`docs/architecture/data-read.md`
 * «Запит читання») from the catalog and bound parameters only; every refusal is
 * `command.invalid` with its input path.
 */
function buildReadPlan(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  query: ReadQuery,
  known: KnownVersions | undefined,
  limits: ReadLimits,
  role: ReadRole
): ReadPlan | { error: CommandError } {
  // Форму з `known` уже перевірив `prepareRead`: ТЧ його не мають. Імена
  // `include` для маркера беруться без перевірки: хибне ім'я відхилить
  // `includeSteps` нижче, а порядок відмов лишається за планом рядків.
  if ("values" in query) return buildValuesPlan(catalog, object, query, role)
  const plan =
    "tabularSection" in query
      ? buildSectionPlan(object, query)
      : buildObjectPlan(
          catalog,
          object,
          query,
          known,
          "include" in query ? (query.include ?? []) : [],
          limits,
          role
        )
  if ("error" in plan || !("include" in query) || query.include === undefined) {
    return plan
  }
  const include = includeSteps(catalog, object, query.include, !("id" in query))
  return "error" in include ? include : { ...plan, include }
}

/** Зв'язування параметрів одного оператора: `$n` за порядком. */
function binder() {
  const params: (string | null)[] = []
  const bind = (value: string | null, cast?: string) => {
    params.push(value)
    return `$${params.length}${cast === undefined ? "" : `::${cast}`}`
  }
  return { params, bind }
}

/** One group of a plan; only the server cuts a date into steps. */
export interface GroupBy {
  attribute: string
  step?: ReportPeriodStep
  /**
   * What the group and those after it on its side count, over the names of the
   * source; the groups before it count everything. Only with a `fold`.
   */
  where?: Filter
}

/**
 * The name of a group in `levels` and in the key of a row: the attribute, with
 * its step when it has one, because one date may stand in several groups.
 */
export const groupName = ({ attribute, step }: GroupBy): string =>
  step === undefined ? attribute : reportGroupKey({ field: attribute, step })

/**
 * Values computed over the sums of one row: a SQL expression and the attribute
 * that names it in the answer and gives the type of its text. `sumOf` gives the
 * aggregate of an attribute in `sum`, zero without rows; with `balance` it gives
 * the balance of the resource whose `balance` column it names. `bind` takes a
 * value as a parameter.
 */
export type GroupValues = (
  sumOf: (attribute: string, balance?: "opening" | "closing") => string,
  bind: ReturnType<typeof binder>["bind"]
) => readonly { attribute: RuntimeAttribute; sql: string }[]

/**
 * The levels of a groups plan, given by the server and never by a request: each
 * is a subset of the names in `groupBy`, the empty one is the grand total.
 * `max` bounds the rows of all levels together; past it the read is refused.
 * With `values` a row carries them instead of the sums.
 */
export interface GroupLevels {
  levels: readonly (readonly string[])[]
  /**
   * How many first groups are groups of rows; those after them are groups of
   * columns, and a level is a start of the rows with a start of the columns.
   * Absent — all of them are of rows.
   */
  rowGroups?: number
  max: number
  values?: GroupValues
  /**
   * The document of a source by document. Grouped by it, a row carries its
   * `place` in time.
   */
  recorder?: LevelsRecorder
}

/** Ключ плану: реквізит відповіді, його колонки у `FROM` і пари рядка. */
interface GroupKey {
  attribute: RuntimeAttribute
  columns: string[]
  pairs: string[]
  /** Колонка ознаки «рядка не видно»; є лише в поля через посилання. */
  hidden?: string
  /** Чим ключ стоїть у часі; без цього — звичайний вимір. */
  time?: "period" | "recorder"
  /** Колонка ознаки «пройшов відбір групи»: ключ і в часової групи. */
  passed?: string
}

/** Рівень плану: ключі, за якими він згортає, і його число `GROUPING(…)`. */
interface GroupLevel {
  keys: readonly RuntimeAttribute[]
  grouping: string
}

/** The grouped and the summed attributes, the levels and the row bound. */
interface GroupsShape {
  keys: readonly RuntimeAttribute[]
  sums: readonly RuntimeAttribute[]
  levels: readonly GroupLevel[]
  max: number
}

/** The statement of a groups form and how its rows become groups. */
export interface GroupsPlan {
  statement: ReadStatement
  groups: GroupsShape
}

/**
 * Реквізит, який називає `groupBy` чи `sum`: правило судить предикат T0, тож
 * ключ і версія, що реквізиту не мають, відмовляють. Лінивість — окремо, бо
 * лише вона має причину.
 */
function aggregated(
  columns: ReadonlyMap<string, FilterColumn>,
  name: string,
  path: string,
  allowed: typeof attributeGroupable
): RuntimeAttribute | { error: CommandError } {
  const attribute = columns.get(name)?.attribute
  if (attribute?.load === "lazy") return invalid(path, "structural", "lazy")
  return attribute !== undefined && allowed(attribute)
    ? attribute
    : invalid(path, "structural")
}

/**
 * Рівні плану з їхніми числами `GROUPING(…)`: перший аргумент — старший біт,
 * одиниця — ключ згорнуто. Рівні складає сервер, тож хибний перелік — дефект
 * виклику, а не відмова: повторений рівень Postgres віддав би двічі, і суми
 * подвоїлись би мовчки.
 */
function groupLevels(
  keys: readonly RuntimeAttribute[],
  levels: GroupLevels["levels"]
): GroupLevel[] {
  const planned = levels.map((names) => {
    if (names.some((name) => !keys.some((key) => key.name === name))) {
      throw new Error("a level names an attribute outside groupBy")
    }
    return {
      keys: keys.filter((key) => names.includes(key.name)),
      grouping: String(
        keys.reduce((n, key) => n * 2 + (names.includes(key.name) ? 0 : 1), 0)
      ),
    }
  })
  if (new Set(planned.map((l) => l.grouping)).size !== planned.length) {
    throw new Error("a level is repeated")
  }
  if (
    planned.length === 0 ||
    keys.some((key) => !planned.some((level) => level.keys.includes(key)))
  ) {
    throw new Error("an attribute of groupBy is in no level")
  }
  return planned
}

/**
 * План груп — спільний для об'єкта й джерела регістра: ті самі `from`, `where`
 * і параметри, що й у списку чи сторінки. `GROUP BY` — за самими колонками, а
 * текст лише в проєкції: за текстом `1.0` і `1.00` стали б двома групами. Пара —
 * дві колонки. Межа — на один рядок більша за `max`: зайвий рядок каже, що межу
 * перейдено. Кілька рівнів рахує той самий оператор через `GROUPING SETS`, і
 * рівень рядка каже `GROUPING(…)`: `NULL` ключа — це й порожнє значення.
 * Значення над сумами (`values`) рахує зовнішній `SELECT`: там агрегати вже
 * згорнуто на рівні рядка, тож вираз пише кожен з них один раз, а не сумує
 * рядки знову.
 *
 * Час (`recorder`, `balance`) додає одне вікно над тими самими рівнями: у ньому
 * наростає залишок і за ним стоять документи, тож число й порядок не
 * розходяться. Рядок згорнутого джерела (`levelRows`) каже, до якого рівня він
 * доводить групу; рівень глибше, де лише такі рядки, відпадає після вікна, і
 * межа рахує те, що лишилось.
 */
function groupsPlan(
  query: { groupBy: readonly GroupBy[]; sum?: readonly string[] | undefined },
  from: string,
  where: string,
  columns: ReadonlyMap<string, FilterColumn>,
  { params, bind }: ReturnType<typeof binder>,
  {
    levels: names,
    rowGroups = query.groupBy.length,
    max,
    values,
    recorder,
    fold,
    rows,
  }: GroupLevels & { fold?: LevelsFold; rows?: LevelRows }
): GroupsPlan | { error: CommandError } {
  const planned: GroupKey[] = []
  for (const [i, group] of query.groupBy.entries()) {
    const { attribute: name, step } = group
    const flag = rows?.passed.get(group)
    const passed = flag === undefined ? {} : { passed: `t.${ident(flag)}` }
    const path = `groupBy.${i}.attribute`
    const attribute = aggregated(columns, name, path, attributeGroupable)
    if ("error" in attribute) return attribute
    if (step === undefined) {
      const hidden = columns.get(name)?.hidden
      planned.push({
        attribute,
        columns: [
          ...columnsOf(attribute),
          ...(hidden === undefined ? [] : [hidden]),
        ].map((column) => `t.${ident(column)}`),
        pairs: attributePairs([attribute], "t"),
        ...(hidden === undefined ? {} : { hidden }),
        ...(name === recorder?.attribute ? { time: "recorder" as const } : {}),
        ...passed,
      })
      continue
    }
    const start = periodStart(`t.${ident(attribute.column)}`, step)
    const own = groupName(group)
    planned.push({
      // Дата двома кроками — два ключі: спільна колонка відповіді їх злила б.
      attribute: { ...attribute, name: own, column: own },
      columns: [start],
      pairs: [`${literal(own)}, ${start}`],
      time: "period",
      ...passed,
    })
  }
  const keys = planned.map(({ attribute }) => attribute)
  const sums: RuntimeAttribute[] = []
  for (const [i, name] of (query.sum ?? []).entries()) {
    const attribute = aggregated(columns, name, `sum.${i}`, attributeSummable)
    if ("error" in attribute) return attribute
    sums.push(attribute)
  }
  // Порожній ключ — свій літерал: `jsonbBuildObject` без пар кидає.
  const key =
    keys.length === 0
      ? "'{}'"
      : `${jsonbBuildObject(planned.flatMap(({ pairs }) => pairs))}::text`
  const flags = planned.flatMap(({ attribute, hidden }) =>
    hidden === undefined
      ? []
      : [`${literal(attribute.name)}, t.${ident(hidden)}`]
  )
  const hiddenText =
    flags.length === 0 ? "" : `, ${jsonbBuildObject(flags)}::text AS hidden`
  const sumText = (pairs: readonly string[]) =>
    pairs.length === 0 ? "" : `, ${jsonbBuildObject([...pairs])}::text AS sum`
  // Голі агрегати — для зовнішнього `SELECT`. Порожня вибірка має нуль уже тут:
  // `NULL` значення тоді означає лише власну невизначеність виразу.
  const sum =
    values === undefined
      ? sumText(
          sums.map(
            ({ column }) => `${literal(column)}, sum(t.${ident(column)})::text`
          )
        )
      : sums
          .map(
            ({ column }, i) =>
              `, coalesce(pg_catalog.sum(t.${ident(column)}), 0) AS s${i}`
          )
          .join("")
  const flagOf = ({ passed }: GroupKey) =>
    passed === undefined ? [] : [passed]
  const levels = groupLevels(keys, names)
  const columnList = (of: readonly RuntimeAttribute[]) =>
    planned
      .filter(({ attribute }) => of.includes(attribute))
      .flatMap((k) => [...k.columns, ...flagOf(k)])
      .join(", ")
  let level = ""
  let groupBy = ""
  // Пара — один біт: обидві її колонки згортаються разом.
  const grouping = `GROUPING(${planned.map((k) => k.columns[0]).join(", ")})`
  if (levels.length > 1) {
    level = `, ${grouping}::text AS level`
    groupBy = ` GROUP BY GROUPING SETS (${levels
      .map((l) => `(${columnList(l.keys)})`)
      .join(", ")})`
  } else if (keys.length > 0) {
    // Без `GROUP BY` порожня вибірка дає один рядок підсумку, а не жодного.
    groupBy = ` GROUP BY ${columnList(keys)}`
  }
  const limit = ` LIMIT ${bind(String(max + 1))}`
  const document = planned.find(({ time }) => time === "recorder")
  const place =
    document === undefined
      ? ""
      : `, ${documentPlaceText(
          `pg_catalog.min(t.${ident(recorder!.moment)})`,
          document.attribute
        )} AS place`
  const balance = fold?.balance
  let running = ""
  let window = ""
  let shown = ""
  if (balance !== undefined || document !== undefined) {
    const partition = [
      ...(levels.length > 1 ? [grouping] : []),
      ...planned.flatMap((k) => [
        ...(k.time === undefined ? k.columns : []),
        ...flagOf(k),
      ]),
    ]
    // Період — перед документом, хоч де він стоїть у групах: документ із
    // рухами в кількох місяцях наростає в кожному з них.
    const order = [
      ...planned.flatMap((k) =>
        k.time === "period" ? [`${k.columns[0]} NULLS FIRST`] : []
      ),
      ...(document === undefined
        ? []
        : documentOrder(
            `pg_catalog.min(t.${ident(recorder!.moment)})`,
            document.attribute
          )),
    ]
    window = ` WINDOW w AS (${[
      ...(partition.length === 0
        ? []
        : [`PARTITION BY ${partition.join(", ")}`]),
      ...(order.length === 0 ? [] : [`ORDER BY ${order.join(", ")}`]),
      "ROWS UNBOUNDED PRECEDING",
    ].join(" ")})`
  }
  const sumColumn = (name: string) => {
    const index = sums.findIndex((attribute) => attribute.name === name)
    if (index === -1) throw new Error("a value reads an attribute outside sum")
    return { index, column: `t.${ident(sums[index]!.column)}` }
  }
  // Залишок наростає лише для ресурсів, чиї обороти запит сумує: решту судило
  // саме згортання.
  const summed = (name: string) => sums.some((sum) => sum.name === name)
  const resources = (balance?.resources ?? []).filter(
    ({ receipt, expense }) => summed(receipt) && summed(expense)
  )
  if (balance !== undefined && rows !== undefined) {
    if (values === undefined) throw new Error("a balance has no values")
    running = resources
      .map(({ balance: name, receipt, expense }, i) => {
        const opening = `t.${ident(rows.openings.get(name)!)}`
        const turnover = `${sumColumn(receipt).column} - ${sumColumn(expense).column}`
        return `, coalesce(pg_catalog.sum(pg_catalog.sum(${opening} + ${turnover})) OVER w, 0) AS c${i}`
      })
      .join("")
  }
  const shownWhen: string[] = []
  if (rows?.reach !== undefined && planned.length > 0) {
    // Число груп рівня рядка; порожня вибірка підсумку не ховає.
    const reached = (name: string, groups: readonly GroupKey[]) =>
      `coalesce(pg_catalog.max(t.${ident(name)}), 0) >= ${[
        groups.length,
        ...groups.map((k) => `GROUPING(${k.columns[0]})`),
      ].join(" - ")}`
    // Два окремі найбільші чесні: з двох глибин рядків згорнутого одна не
    // менша за іншу в обох боках, тож обидва досягає той самий рядок. Рядок, що
    // не пройшов відбору поля, цього не ламає: ознака тримає його в іншій групі.
    shownWhen.push(
      reached(rows.reach, planned.slice(0, rowGroups)),
      ...(rows.across === undefined
        ? []
        : [reached(rows.across, planned.slice(rowGroups))])
    )
  }
  // У згорнутого ключа ознака порожня, а своя завжди `true` чи `false`.
  shownWhen.push(
    ...planned.flatMap(flagOf).map((flag) => `${flag} IS NOT FALSE`)
  )
  if (shownWhen.length > 0) shown = `, ${shownWhen.join(" AND ")} AS shown`
  const text = `SELECT ${key} AS key${hiddenText}, count(*) AS n${sum}${level}${place}${running}${shown} FROM ${from}${where}${groupBy}${window}`
  if (values === undefined) {
    if (place !== "") throw new Error("a place has no values")
    return {
      statement: { text: `${text}${limit}`, params },
      groups: { keys, sums, levels, max },
    }
  }
  const sumOf = (name: string) => `g.s${sumColumn(name).index}`
  const computed = values((name, value) => {
    if (value === undefined) return sumOf(name)
    const index = resources.findIndex(({ balance: own }) => own === name)
    if (index === -1) throw new Error("a value reads an unknown balance")
    const { receipt, expense } = resources[index]!
    return value === "closing"
      ? `g.c${index}`
      : `(g.c${index} - (${sumOf(receipt)} - ${sumOf(expense)}))`
  }, bind)
  const outer = sumText(
    computed.map(
      ({ attribute, sql }) => `${literal(attribute.column)}, (${sql})::text`
    )
  )
  return {
    statement: {
      // Рядки поза відповіддю в межу не входять, тож вона стоїть після них.
      text:
        `SELECT g.key${flags.length === 0 ? "" : ", g.hidden"}, g.n${level === "" ? "" : ", g.level"}${place === "" ? "" : ", g.place"}${outer} FROM ` +
        (shown === ""
          ? `(${text}${limit}) g`
          : `(${text}) g WHERE g.shown${limit}`),
      params,
    },
    groups: {
      keys,
      sums: computed.map(({ attribute }) => attribute),
      levels,
      max,
    },
  }
}

/** `groupBy` запиту: план груп з одним рівнем — самим ключем; межу дає вхід. */
function requestGroups(
  query: Parameters<typeof groupsPlan>[0],
  from: string,
  where: string,
  columns: ReadonlyMap<string, FilterColumn>,
  binding: ReturnType<typeof binder>,
  { groups: max }: ReadLimits
): ReadPlan | { error: CommandError } {
  const levels = [query.groupBy.map(groupName)]
  const plan = groupsPlan(query, from, where, columns, binding, { levels, max })
  return "error" in plan ? plan : { ...plan, result: "groups" }
}

type ValuesQuery = Extract<ReadQuery, { values: unknown }>
type ObjectQuery = Exclude<ReadQuery, { tabularSection: string } | ValuesQuery>
type SectionQuery = Extract<ReadQuery, { tabularSection: string }>

/** ТЧ картки: `true` — усі, інакше названі. */
function cardSections(
  object: RuntimeObject,
  selected: true | readonly string[] | undefined
): RuntimeSection[] | { error: CommandError } {
  if (selected === undefined) return []
  if (selected === true) return object.tabularSections
  const sections: RuntimeSection[] = []
  for (const [i, name] of selected.entries()) {
    const section = object.tabularSections.find((s) => s.name === name)
    if (section === undefined)
      return invalid(`tabularSections.${i}`, "structural")
    sections.push(section)
  }
  return sections
}

/** Межа рядків однієї ТЧ: зайвий рядок каже, що межу перейдено. */
const LINES_LIMIT = String(TABULAR_LINES_MAX + 1)

const rowsText = (
  row: string,
  from: string,
  tail: string,
  cells: string | undefined
) =>
  `SELECT ${row} AS row${cells === undefined ? "" : `, ${cells} AS cells`} FROM ${from}${tail}`

/** Сторінка списку з чужими полями, вже вибрана: проєкція стоїть над нею. */
interface ForeignPage extends Pick<ForeignColumns, "plan"> {
  /** The cells of a row as text. */
  cells: string
  /** Сторінка як `t`: колонки рядка, чужі поля й обчислені члени порядку. */
  from: string
  /** Той самий порядок над сторінкою. */
  tail: string
}

/**
 * Спершу сторінка, тоді JSON: в одному операторі база будувала б `row` і
 * `cells` кожному рядку відбору ще до сортування й `LIMIT`. Зовнішній порядок —
 * над щонайбільше сторінкою; віконна функція замість нього сортувала б увесь
 * відбір. Колонки названо: гість має право не на кожну.
 */
function foreignPage(
  object: RuntimeObject,
  { from, taken, prefix, cells, plan }: ForeignColumns,
  terms: readonly OrderTerm[],
  tail: string
): ForeignPage {
  const own = [
    object.key,
    object.versionColumn,
    ...object.attributes
      .filter(({ load }) => load !== "lazy")
      .flatMap(columnsOf),
  ]
  const computed: string[] = []
  const outer = terms.map(({ sql, suffix, column }, i): OrderTerm => {
    const name = column ?? `${prefix}_order${i}`
    if (column === undefined) computed.push(`${sql} AS ${ident(name)}`)
    return { sql: `t.${ident(name)}`, suffix }
  })
  const list = [
    ...new Set(own.map((column) => `t.${ident(column)}`)),
    ...taken.map((name) => `${FOREIGN_FIELDS}.${ident(name)}`),
    ...computed,
  ]
  return {
    from: `(SELECT ${list.join(", ")} FROM ${tableOf(object)} t${from}${tail}) t`,
    tail: ` ORDER BY ${orderText(outer)}`,
    cells: cells("t"),
    plan,
  }
}

/**
 * План рядків списку чи картки без ТЧ: з `known` — частинами для
 * `renderKnown`, інакше готовим оператором.
 */
function rowsPlan(
  object: RuntimeObject,
  row: string,
  tail: string,
  params: (string | null)[],
  known: KnownVersions | undefined,
  card: boolean,
  includes: readonly string[],
  page?: ForeignPage
): ReadPlan {
  const from = page?.from ?? `${tableOf(object)} t`
  const result = {
    result: "rows" as const,
    ...(page === undefined ? {} : { foreign: page.plan }),
  }
  const marker =
    known === undefined ? undefined : markerProjection(object, card, includes)
  if (known === undefined || marker === undefined) {
    return {
      statement: { text: rowsText(row, from, tail, page?.cells), params },
      ...result,
    }
  }
  return {
    statement: {
      row,
      marker,
      ...(page === undefined ? {} : { cells: page.cells }),
      from,
      key: object.key,
      version: object.versionColumn,
      tail,
      params,
    },
    known,
    ...result,
  }
}

/**
 * Проходи сторінки за одним власним порожнім полем, чиє місце порожніх не те, що
 * дає індекс: `ORDER BY … DESC NULLS LAST` сортував би весь скоуп. Ключ запит
 * називає останнім у напрямку поля: інакше обхід індексу порядку не дає.
 * Перерахування сортує вираз, індексу він не має. `where` і `orderBy` уже
 * перевірено цілими.
 */
function pagePasses(
  object: RuntimeObject,
  query: Extract<ObjectQuery, { limit: number }>,
  columns: ReadonlyMap<string, FilterColumn>,
  known: KnownVersions | undefined,
  includes: readonly string[]
): PagePasses | undefined {
  // Ключ не останнім уже відхилено, тож ключ другим — це рівно одне поле перед ним.
  const [field, key] = query.orderBy ?? []
  if (field === undefined || key === undefined) return
  if (query.offset !== undefined) return
  if (key.attribute !== object.keyName || key.direction !== field.direction)
    return
  const column = columns.get(field.attribute)
  const attribute = column?.attribute
  if (column === undefined || attribute === undefined) return
  if (!nullsAgainstIndex(field, attribute)) return
  const { direction } = field
  const nullsFirst = nullsFirstOf(field)
  // Без `NULLS`, і поле лишається в порядку навіть там, де воно все порожнє:
  // інакше база не бачить порядку індексу.
  const down = direction === "desc" ? " DESC" : ""
  const order = `t.${ident(column.column)}${down}, t.${ident(object.key)}${down}`
  const plans: PagePasses["plans"][number][] = []
  for (const isNull of [nullsFirst, !nullsFirst]) {
    const rest =
      query.where === undefined ||
      filterWhereNull(query.where, field.attribute, isNull)
    if (rest === false) continue
    const empty: ObjectFilter = { attribute: field.attribute, op: "isNull" }
    const state = isNull ? empty : { not: empty }
    const { params, bind } = binder()
    const where = renderFilter(
      rest === true ? state : { and: [rest, state] },
      columns,
      bind,
      "where"
    )
    if ("error" in where) throw new Error("a checked filter was refused")
    const tail = ` WHERE ${where.sql} ORDER BY ${order} LIMIT $${params.length + 1}`
    plans.push((limit) =>
      rowsPlan(
        object,
        listProjection(object),
        tail,
        [...params, String(limit)],
        known,
        false,
        includes
      )
    )
  }
  return { limit: query.limit, plans }
}

function buildObjectPlan(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  query: ObjectQuery,
  known: KnownVersions | undefined,
  includes: readonly string[],
  limits: ReadLimits,
  role: ReadRole
): ReadPlan | { error: CommandError } {
  const binding = binder()
  const { params, bind } = binding
  const table = tableOf(object)
  if ("id" in query) {
    const sections = cardSections(object, query.tabularSections)
    if ("error" in sections) return sections
    const id = bind(query.id, KEY_CAST)
    // Ключ — з аліасом `t`: умовне читання приєднує `simetra_known`.
    const tail = ` WHERE t.${ident(object.key)} = ${id} LIMIT 1`
    if (sections.length === 0) {
      return rowsPlan(
        object,
        cardProjection(object),
        tail,
        params,
        known,
        true,
        includes
      )
    }
    const tabular = `, ${tabularColumn(sections, bind(LINES_LIMIT))}`
    const text = `SELECT ${cardProjection(object)} AS row${tabular} FROM ${table} t${tail}`
    return { statement: { text, params }, result: "rows", sections }
  }
  const columns = objectColumns(object)
  // Шлях через посилання мають лише список і лічильник: групам він невідомий.
  const foreign =
    "groupBy" in query
      ? undefined
      : foreignColumns(catalog, object, query, role)
  if (foreign !== undefined && "error" in foreign) return foreign
  for (const column of foreign?.columns ?? []) columns.set(column.name, column)
  let where = ""
  if (query.where !== undefined) {
    const rendered = renderFilter(query.where, columns, bind, "where")
    if ("error" in rendered) return rendered
    where = ` WHERE ${rendered.sql}`
  }
  if ("groupBy" in query) {
    return requestGroups(query, `${table} t`, where, columns, binding, limits)
  }
  if ("count" in query) {
    // Межа `READ_COUNT_CAP + 1` усередині: лічильник не сканує понад неї, а
    // зайвий рядок каже, що межу перейдено.
    const limit = bind(String(READ_COUNT_CAP + 1))
    const text = `SELECT count(*) AS n FROM (SELECT 1 FROM ${table} t${foreign?.from ?? ""}${where} LIMIT ${limit}) c`
    return {
      statement: { text, params },
      result: "count",
      ...(foreign === undefined ? {} : { foreign: foreign.plan }),
    }
  }
  const order = orderClause(
    { name: object.keyName, column: object.key },
    columns,
    query.orderBy,
    bind
  )
  if ("error" in order) return order
  let tail = `${where} ORDER BY ${orderText(order.terms)} LIMIT ${bind(String(query.limit))}`
  if (query.offset !== undefined) {
    tail += ` OFFSET ${bind(String(query.offset))}`
  }
  const page =
    foreign === undefined
      ? undefined
      : foreignPage(object, foreign, order.terms, tail)
  const plan = rowsPlan(
    object,
    listProjection(object),
    page?.tail ?? tail,
    params,
    known,
    false,
    includes,
    page
  )
  // Чуже поле індексу списку не має: проходи його сторінки не пришвидшать.
  if (foreign !== undefined) return plan
  const passes = pagePasses(object, query, columns, known, includes)
  return passes === undefined ? plan : { ...plan, passes }
}

/**
 * Клітинки рядків за ключами (спека динамічних списків §5.2): версія — з того
 * самого оператора, бо посилання рядка могло змінитися. Кожен рядок дістають за
 * ключем: ні `ключ = ANY(…)`, ні звичайний `JOIN` під RLS не втримують базу від
 * обходу скоупу. Ключа, чийого рядка читач не бачить, у відповіді просто немає.
 */
function buildValuesPlan(
  catalog: RuntimeCatalog,
  object: RuntimeObject,
  { keys, values }: ValuesQuery,
  role: ReadRole
): ReadPlan | { error: CommandError } {
  const foreign = foreignColumns(catalog, object, { values }, role)
  // Кожне ім'я `values` — шлях: інше вже відхилено.
  if (foreign === undefined) throw new Error("a read by keys has no fields")
  if ("error" in foreign) return foreign
  const row = `${jsonbBuildObject([pairOf(object.key), pairOf(object.versionColumn)])}::text`
  // Колонки названо: гість має право не на кожну.
  const own = [
    ...new Set([object.key, object.versionColumn, ...foreign.roots]),
  ].map((column) => `s.${ident(column)}`)
  const from =
    `unnest($1::${KEY_CAST}[]) AS k(id) CROSS JOIN LATERAL` +
    ` (SELECT ${own.join(", ")} FROM ${tableOf(object)} s` +
    ` WHERE s.${ident(object.key)} = k.id LIMIT 1) t${foreign.from}`
  return {
    statement: {
      text: rowsText(row, from, "", foreign.cells(FOREIGN_FIELDS)),
      // Ключі — UUID (перевірено схемою), тож лапки не потрібні.
      params: [`{${keys.join(",")}}`],
    },
    result: "rows",
    foreign: foreign.plan,
    isByKeys: true,
  }
}

/** `known` плану, коли епоха бази транзакції — його епоха й не `NULL`. */
const knownIn = (
  plan: ReadPlan,
  dbEpoch: string | null
): KnownVersions | undefined =>
  plan.known !== undefined && dbEpoch !== null && plan.known.epoch === dbEpoch
    ? plan.known
    : undefined

/**
 * The statement of a plan in a transaction whose database epoch is
 * `dbEpoch` (`docs/architecture/data-read.md` «Умовне читання й епоха версій»):
 * with `known` of that epoch, rows the client holds at the same version come as
 * markers; otherwise — and always for a plan without `known` — the plain
 * statement. `where`, RLS and order do not change: the marker only replaces the
 * projection of a row already selected.
 */
export function renderKnown(
  plan: ReadPlan,
  dbEpoch: string | null
): ReadStatement {
  if (plan.known === undefined) return plan.statement
  const { row, marker, cells, from, key, version, tail, params } =
    plan.statement
  const known = knownIn(plan, dbEpoch)
  if (known === undefined)
    return { text: rowsText(row, from, tail, cells), params }
  // Масиви — текстом масиву Postgres: порт приймає лише `string | null`.
  // Ключі — UUID, версії — цілі (перевірено `knownSchema`), тож лапки не
  // потрібні. Ключі без повторів: рядок має щонайбільше один збіг, і `JOIN`
  // не множить рядків.
  const keys = `$${params.length + 1}::${KEY_CAST}[]`
  const versions = `$${params.length + 2}::${VERSION_CAST}[]`
  const text =
    `SELECT CASE WHEN t.${ident(version)} = simetra_known.simetra_known_version` +
    ` THEN ${marker} ELSE ${row} END AS row` +
    // Чуже значення міняється без версії рядка, тож іде й поруч із маркером.
    `${cells === undefined ? "" : `, ${cells} AS cells`} FROM ${from}` +
    ` LEFT JOIN unnest(${keys}, ${versions}) WITH ORDINALITY` +
    ` AS simetra_known(simetra_known_key, simetra_known_version, simetra_known_position)` +
    ` ON simetra_known.simetra_known_key = t.${ident(key)}${tail}`
  return {
    text,
    params: [
      ...params,
      `{${known.keys.join(",")}}`,
      `{${known.versions.join(",")}}`,
    ],
  }
}

/**
 * Форми ТЧ (читання даних «Запит читання»): «ТЧ власника» — рядок власника з
 * його версією й корельованим підзапитом ТЧ; сторінка й лічильник — над
 * таблицею ТЧ тими самими правилами, що й список об'єкта.
 */
function buildSectionPlan(
  object: RuntimeObject,
  query: SectionQuery
): ReadPlan | { error: CommandError } {
  const section = object.tabularSections.find(
    (s) => s.name === query.tabularSection
  )
  if (section === undefined) return invalid("tabularSection", "structural")
  const { params, bind } = binder()
  const owner = tableOf(object)
  const sections = [section]
  if ("owner" in query) {
    const id = bind(query.owner, KEY_CAST)
    const text =
      `SELECT t.${ident(object.versionColumn)}::text AS owner_version, ` +
      `${tabularColumn(sections, bind(LINES_LIMIT))} FROM ${owner} t` +
      ` WHERE ${ident(object.key)} = ${id} LIMIT 1`
    return { statement: { text, params }, result: "lines", sections }
  }
  const columns = sectionColumns(section)
  let where = ""
  // Значення вже перевірене фільтром як UUID колонки власника.
  const parent = topLevelParentEq(query.where, section.parentName)
  // Id власника зв'язується раз і лише там, де оператор його згадує:
  // незгаданий параметр Postgres відхиляє.
  let ownerParam: string | undefined
  const ownerId = () => (ownerParam ??= bind(parent as string, KEY_CAST))
  if (query.where !== undefined) {
    const rendered = renderFilter(query.where, columns, bind, "where")
    if ("error" in rendered) return rendered
    where = ` WHERE ${rendered.sql}`
    if (typeof parent === "string") {
      // Решта колонок складеного FK — з того самого рядка власника: умова
      // за `(org_id, parent_id)` бере похідний індекс.
      for (const [column, target] of parentKeyOf(section)) {
        if (column === section.parent) continue
        where +=
          ` AND ${ident(column)} = (SELECT o.${ident(target)} FROM ${owner} o` +
          ` WHERE o.${ident(object.key)} = ${ownerId()})`
      }
    }
  }
  const table = tableOf(section)
  if ("count" in query) {
    // Лічильник одного власника обмежений самою ТЧ; інший — межею 10 000.
    if (typeof parent === "string") {
      const text = `SELECT count(*) AS n FROM ${table} t${where}`
      return { statement: { text, params }, result: "count", uncapped: true }
    }
    const limit = bind(String(READ_COUNT_CAP + 1))
    const text = `SELECT count(*) AS n FROM (SELECT 1 FROM ${table} t${where} LIMIT ${limit}) c`
    return { statement: { text, params }, result: "count" }
  }
  const order = orderClause(
    { name: section.keyName, column: section.key },
    columns,
    query.orderBy,
    bind,
    [section.lineNumber]
  )
  if ("error" in order) return order
  const orderSql = orderText(order.terms)
  // Версія власника — тим самим оператором, тобто з того самого знімка.
  const ownerVersion =
    typeof parent !== "string"
      ? ""
      : `(SELECT o.${ident(object.versionColumn)}::text FROM ${owner} o` +
        ` WHERE o.${ident(object.key)} = ${ownerId()}) AS owner_version, `
  let inner =
    `SELECT ${lineProjection(section, "t")} AS r, row_number() OVER (ORDER BY ${orderSql}) AS n` +
    ` FROM ${table} t${where} ORDER BY ${orderSql} LIMIT ${bind(String(query.limit))}`
  if (query.offset !== undefined) {
    inner += ` OFFSET ${bind(String(query.offset))}`
  }
  const text =
    `SELECT ${ownerVersion}jsonb_build_object(${literal(section.table.name)},` +
    ` coalesce(jsonb_agg(x.r ORDER BY x.n), '[]'))::text AS tabular FROM (${inner}) x`
  return { statement: { text, params }, result: "lines", sections }
}

/**
 * The row of a register source — its main table or a virtual table
 * function — as text of a `jsonb` object of the source columns, `numeric`
 * and `bigint` as text (ADR-0065), for the strict decoder of the source
 * columns. One builder for the server read of a register and the balance read
 * of posting.
 */
// Явний перелік колонок, а не `to_jsonb(t)`: функція `RETURNS TABLE` з
// однією колонкою для Postgres скалярна, і `t` був би значенням, а не рядком;
// колонки поза каталогом у рядок не потрапляють.
export function sourceRowProjection(
  columns: readonly RuntimeAttribute[]
): string {
  return `${jsonbBuildObject(attributePairs(columns, "t", true))}::text`
}

/** The object form of a register `source`: it names a virtual table. */
type VirtualSource = Exclude<RegisterReadQuery["source"], string>
type VirtualTable = RuntimeRegister["virtualTables"][number]

const MOMENT_CAST = "timestamptz"

/**
 * Аргументи функції віртуальної таблиці в іменованій нотації — за переліком
 * параметрів запису каталогу (регістри «Серверне читання»), кожен зв'язаним параметром з
 * приведенням. `recorder` — два параметри функції: мітка виду документа
 * (`p_recorder_type` = `kindLabel` його запису) і id; документ — лише той, що
 * пише рухи в цей регістр (`recorderForeignKeys`). Відсутній параметр — `NULL`:
 * так його розуміє функція (`p_at` — поточні `totals`, `p_inclusive` — `false`).
 */
function sourceArguments(
  catalog: RuntimeCatalog,
  register: RuntimeRegister,
  table: VirtualTable,
  source: VirtualSource | LevelsClosing,
  bind: (value: string | null, cast: string) => string
): string[] | { error: CommandError } {
  // Межі моменту — лише в формі своєї віртуальної таблиці; схема їх перевірила.
  const moments = source as Partial<Record<"at" | "from" | "to", string | null>>
  // Схема джерела одна на всі регістри, а перелік параметрів у кожного свій:
  // пропущений параметр мовчки дав би вибірку без межі.
  for (const [name, value] of Object.entries(source)) {
    // `start` має лише залишок звіту: він поправляє `at`, а не йде у функцію.
    if (name === "virtualTable" || name === "start" || value === undefined)
      continue
    if (!(table.parameters as readonly string[]).includes(name))
      return invalid(`source.${name}`, "structural", SOURCE_PARAMETER_UNKNOWN)
  }
  const args: string[] = []
  for (const parameter of table.parameters) {
    switch (parameter) {
      case "at": {
        const at = bind(moments.at ?? null, MOMENT_CAST)
        // Початок має лише кінець відрізка звіту: коли він пізніший за кінець,
        // залишок — перед ним. Вираз, а не `greatest`: порожній `to` лишається
        // порожнім.
        const from = "start" in source ? source.start : null
        const start = from === null ? "" : bind(from, MOMENT_CAST)
        args.push(
          `p_at => ${
            from === null
              ? at
              : `CASE WHEN ${start} > ${at} THEN ${start} - '1 microsecond'::pg_catalog.interval ELSE ${at} END`
          }`
        )
        break
      }
      case "from":
      case "to":
        args.push(
          `p_${parameter} => ${bind(moments[parameter] ?? null, MOMENT_CAST)}`
        )
        break
      case "inclusive": {
        const inclusive = "inclusive" in source ? source.inclusive : undefined
        args.push(
          `p_inclusive => ${bind(inclusive === undefined ? null : String(inclusive), "boolean")}`
        )
        break
      }
      case "recorder": {
        const recorder = "recorder" in source ? source.recorder : undefined
        let label: string | null = null
        if (recorder !== undefined) {
          const document = catalog.objects.find(
            (o) =>
              o.kind === recorder.object.kind &&
              o.name === recorder.object.name &&
              o.operations?.post?.recorderForeignKeys.some(
                (f) => f.registerId === register.id
              ) === true
          )
          if (document === undefined) {
            return invalid("source.recorder.object", "structural")
          }
          label = document.kindLabel
        }
        args.push(
          `p_recorder_type => ${bind(label, "text")}`,
          `p_recorder_id => ${bind(recorder?.id ?? null, KEY_CAST)}`
        )
        break
      }
      case "periodicity": {
        const periodicity = "periodicity" in source ? source.periodicity : null
        args.push(`p_periodicity => ${bind(periodicity, "text")}`)
        break
      }
      default: {
        // Пропущений параметр мовчки дав би виклик без аргументу.
        const unhandled: never = parameter
        throw new Error(`unreachable: parameter ${String(unhandled)}`)
      }
    }
  }
  return args
}

/** Фізичні колонки джерела; мітка пари — з колляцією своєї колонки. */
const resultColumns = (
  columns: readonly RuntimeAttribute[]
): VirtualTableSourceColumn[] =>
  columns.flatMap(({ column, pair }) => [
    ...(pair === undefined
      ? []
      : [{ name: pair.typeColumn, collation: PAIR_LABEL_COLLATION }]),
    { name: column },
  ])

/**
 * The scopes a server read of a source is narrowed to: `column` of the source,
 * from the catalog, and the ids from the database. The condition stands beside
 * the filter of the request, never inside it; no ids give no rows.
 */
export interface SourceNarrowing {
  column: string
  ids: readonly string[]
}

/** `FROM` і `WHERE` джерела регістра та його колонки. */
interface RegisterSelection {
  from: string
  where: string
  columns: readonly RuntimeAttribute[]
  filterColumns: ReadonlyMap<string, FilterColumn>
  key: readonly string[]
}

/**
 * Вибірка джерела регістра, спільна для кожної форми його читання: `FROM`
 * основної таблиці чи функції віртуальної таблиці з аргументами лише
 * зв'язаними параметрами й фільтр над колонками джерела. `rows` — двійник
 * функції без згортання: його рядок — доданок, тож умова може стояти лише над
 * ключем таблиці.
 */
function registerSelection(
  catalog: RuntimeCatalog,
  register: RuntimeRegister,
  {
    source,
    where: filter,
    narrow,
    rows = false,
  }: Pick<RegisterReadQuery, "where"> & {
    source: RegisterReadQuery["source"] | LevelsClosing
    narrow?: SourceNarrowing
    rows?: boolean
  },
  bind: ReturnType<typeof binder>["bind"]
): RegisterSelection | { error: CommandError } {
  const table = registerSource(register, source)
  if (table === undefined) {
    return invalid(
      typeof source === "string" ? "source" : "source.virtualTable",
      "structural"
    )
  }
  let from: string
  // Чим є `FROM`, каже запис джерела, а не його ім'я.
  if ("function" in table) {
    // Функцію має лише запис віртуальної таблиці, а його називає тільки
    // об'єктна форма `source`; TypeScript цього зв'язку не бачить.
    const virtual = source as VirtualSource | LevelsClosing
    const args = sourceArguments(catalog, register, table, virtual, bind)
    if ("error" in args) return args
    const called = rows ? table.rows : table.function
    if (called === undefined)
      throw new Error(`the virtual table ${table.kind} has no ungrouped rows`)
    const { schema, name } = called
    const call = `${ident(schema)}.${ident(name)}(${args.join(", ")})`
    from = `${virtualTableSource(call, resultColumns(table.columns))} t`
  } else {
    from = `${tableOf(table)} t`
  }
  const { columns, key } = table
  const filterColumns = attributeColumns(columns)
  const conditions: string[] = []
  if (filter !== undefined) {
    const rendered = renderFilter(filter, filterColumns, bind, "where")
    if ("error" in rendered) return rendered
    conditions.push(rendered.sql)
  }
  if (rows) {
    // Міра доданка — ще не число групи: умова над нею відсіяла б частину суми.
    const judged = [
      ...(filter === undefined ? [] : conditionLeaves(filter, "where")).flatMap(
        ({ leaf }) => columnsOf(filterColumns.get(leaf.attribute)!.attribute!)
      ),
      ...(narrow === undefined ? [] : [narrow.column]),
    ]
    if (!judged.every((column) => key.includes(column)))
      throw new Error("a filter over ungrouped rows names a column off the key")
  }
  if (narrow !== undefined) {
    // Готовий масив, а не підзапит: `IN (SELECT …)` дає ті самі рядки, але в
    // тіло функції не переноситься, і база читає всі скоупи (ADR-0212).
    const ids = bind(`{${narrow.ids.join(",")}}`, `${KEY_CAST}[]`)
    conditions.push(`t.${ident(narrow.column)} = ANY (${ids})`)
  }
  const where =
    conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`
  return { from, where, columns, filterColumns, key }
}

/**
 * План читання регістра (регістри «Серверне читання»): вибірка —
 * {@link registerSelection}, порядок — над колонками джерела тим самим
 * будівником, що й у об'єкта; сторінка — з ключем джерела (`docs/architecture/registers.md`), лічильник — з межею
 * `READ_COUNT_CAP`, групи — {@link groupsPlan}. Рядок — `sourceRowProjection`,
 * декодер — `decodeValues`.
 */
function buildRegisterPlan(
  catalog: RuntimeCatalog,
  register: RuntimeRegister,
  query: RegisterReadQuery,
  limits: ReadLimits
): ReadPlan | { error: CommandError } {
  const binding = binder()
  const { params, bind } = binding
  const selection = registerSelection(catalog, register, query, bind)
  if ("error" in selection) return selection
  const { from, where, columns, filterColumns, key } = selection
  if ("groupBy" in query) {
    return requestGroups(query, from, where, filterColumns, binding, limits)
  }
  if ("count" in query) {
    const limit = bind(String(READ_COUNT_CAP + 1))
    const text = `SELECT count(*) AS n FROM (SELECT 1 FROM ${from}${where} LIMIT ${limit}) c`
    return { statement: { text, params }, result: "count" }
  }
  const order = sourceOrder(key, filterColumns, query.orderBy, bind)
  if ("error" in order) return order
  // JSON рядка — над готовою сторінкою: поруч із сортуванням база рахувала б
  // його для кожного рядка джерела. Колонки — поіменно: `t.*` вимагав би права
  // й на ті, що поза каталогом. Перелік проєкції вже несе й колонки порядку: ключ
  // джерела й члени `orderBy` — лише з його колонок (`registerIssues`,
  // `orderTerm`).
  const list = resultColumns(columns).map(({ name }) => `t.${ident(name)}`)
  let page = `SELECT ${list.join(", ")} FROM ${from}${where}${order.sql} LIMIT ${bind(String(query.limit))}`
  if (query.offset !== undefined) {
    page += ` OFFSET ${bind(String(query.offset))}`
  }
  // Порядок підзапиту Postgres назовні не обіцяє, тож він стоїть і тут — тим
  // самим рядком: другий виклик `sourceOrder` зв'язав би параметри вдруге.
  const text = `SELECT ${sourceRowProjection(columns)} AS row FROM (${page}) t${order.sql}`
  return { statement: { text, params }, result: "rows", columns }
}

/**
 * Оператор цілі `include`: id з декодованих рядків першого оператора,
 * унікальні, без `null`; без id оператора немає. Параметр на id, як `in`
 * фільтра. Рядок цілі — та сама проєкція, що й її власний список.
 */
function includeStatement(
  step: IncludeStep,
  rows: readonly Record<string, unknown>[]
): ReadStatement | undefined {
  const ids: string[] = []
  for (const row of rows) {
    for (const name of step.attributes) {
      const id = row[name]
      if (id === null || id === undefined) continue
      if (typeof id !== "string" || !UUID_TEXT.test(id)) {
        throw new Error("include id is not a UUID")
      }
      if (!ids.includes(id)) ids.push(id)
    }
  }
  if (ids.length === 0) return undefined
  const { target } = step
  const placeholders = ids.map((_, i) => `$${i + 1}::${KEY_CAST}`)
  return {
    text:
      `SELECT ${listProjection(target)} AS row FROM ${tableOf(target)} t` +
      ` WHERE ${ident(target.key)} = ANY(ARRAY[${placeholders.join(", ")}])`,
    params: ids,
  }
}

const textOf = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw new Error(`read ${what} is not text`)
  return value
}

const decodeRows = (
  object: RuntimeObject,
  rows: readonly Record<string, unknown>[]
): Record<string, unknown>[] =>
  rows.map((r) => decodeReadRow(object, textOf(r.row, "row")))

/**
 * ТЧ з колонки `tabular` у формі передачі (за id ТЧ) — декодує їх
 * `decodeReadRow`. Понад `TABULAR_LINES_MAX` рядків — відмова, а не
 * обрізання: межу перевіряє T3 до декодування.
 */
function decodeSections(
  object: RuntimeObject,
  sections: readonly RuntimeSection[],
  column: unknown
): { wire: Record<string, unknown> } | { error: CommandError } {
  const tabular = parse(textOf(column, "tabular"))
  if (!isPlainObject(tabular)) throw new Error("read tabular is not an object")
  const out = new Map<string, unknown>()
  for (const section of sections) {
    const lines = tabular[section.table.name]
    if (!Array.isArray(lines)) throw new Error("read lines are not an array")
    if (lines.length > TABULAR_LINES_MAX) {
      return {
        error: withObject(
          invalid(section.name, "attribute", "tabular-too-large").error,
          object
        ),
      }
    }
    out.set(section.id, linesWire(section, lines))
  }
  return { wire: Object.fromEntries(out) }
}

/** Runs one statement of a read in its transaction; `object` — its phase. */
export type ReadStatementRunner = (
  statement: ReadStatement,
  object: ReadTarget
) => Promise<readonly Record<string, unknown>[]>

/** Рядки проходів: наступний іде, лише коли сторінка ще не повна. */
async function passRows(
  target: ReadTarget,
  { limit, plans }: PagePasses,
  run: ReadStatementRunner,
  dbEpoch: string | null
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []
  for (const plan of plans) {
    if (rows.length >= limit) break
    const pass = plan(limit - rows.length)
    rows.push(...(await run(renderKnown(pass, dbEpoch), target)))
  }
  return rows
}

/**
 * Executes a plan through `run` — the first statement, rendered for the
 * transaction's database epoch `dbEpoch` ({@link renderKnown}), then one
 * statement per `include` target, all in the caller's transaction — and
 * builds the result; a tabular section over `TABULAR_LINES_MAX` lines and
 * groups over the bound of the plan are an `error`. A register `target` reads one
 * statement, its rows decoded strictly by the source columns. Throws what `run` throws, and on a row of
 * the wrong shape (a marker the statement could not answer among them, a
 * register value outside the catalog); the caller maps the latter to
 * `command.internal`. `inPasses` reads a page by `plan.passes` when it has them:
 * only for a transaction with one snapshot, where a row cannot move between the
 * statements.
 */
export async function executeRead(
  target: ReadTarget,
  plan: ReadPlan,
  run: ReadStatementRunner,
  dbEpoch: string | null,
  inPasses = false
): Promise<ReadPartValue | { error: CommandError }> {
  const rows =
    inPasses && plan.passes !== undefined
      ? await passRows(target, plan.passes, run, dbEpoch)
      : await run(renderKnown(plan, dbEpoch), target)
  if (plan.groups !== undefined) return groupsResult(target, plan.groups, rows)
  if (isRegister(target)) return sourceResult(plan, rows)
  const object = target
  // Маркер — лише від умовного оператора: інакше позицій нема.
  const known = knownIn(plan, dbEpoch)?.keys.length ?? 0
  const answer = readResult(object, plan, rows, known)
  const { foreign } = plan
  const result =
    foreign === undefined || !("rows" in answer)
      ? answer
      : { ...answer, cells: rows.map((row) => rowCells(foreign, row.cells)) }
  if (plan.include === undefined || !("rows" in result)) return result
  // Маркерний рядок несе колонки посилань у `copies`: id цілей беруться і з
  // повних рядків, і з маркерів.
  const read = (
    result.rows as Array<Record<string, unknown> | KnownMarker>
  ).map((row) =>
    Object.hasOwn(row, object.keyName) || !Object.hasOwn(row, "known")
      ? (row as Record<string, unknown>)
      : ((row as KnownMarker).copies ?? {})
  )
  const included: NonNullable<ReadRows["included"]> = {}
  for (const step of plan.include) {
    const statement = includeStatement(step, read)
    const key = `${step.target.kind}.${step.target.name}`
    included[key] =
      statement === undefined
        ? []
        : decodeRows(step.target, await run(statement, step.target))
  }
  return { ...result, included }
}

/**
 * Клітинки рядка з колонки `cells` кодеком клітинок T0: у базі вони мають
 * короткі імена, у формі передачі — шляхи. Схована клітинка порожня вже з бази.
 */
function rowCells({ fields }: ForeignPlan, value: unknown): ReadCells {
  const raw = parse(textOf(value, "cells"))
  if (!isPlainObject(raw) || !isPlainObject(raw.values))
    throw new Error("read cells are not an object")
  const { values } = raw
  const hidden = hiddenKeys(
    raw.hidden,
    fields.map(({ attribute }) => attribute)
  )
  return decodeCells(
    fields,
    {
      values: Object.fromEntries(
        fields.map(({ attribute, short }) => [attribute.column, values[short]])
      ),
      hidden: fields.flatMap(({ attribute: { name, column } }) =>
        hidden.includes(name) ? [column] : []
      ),
    },
    { strict: true }
  )
}

/** Ключі, чиїх рядків не видно; у згорнутого ключа рівня ознаки немає. */
function hiddenKeys(
  flags: unknown,
  keys: readonly RuntimeAttribute[]
): string[] {
  if (!isPlainObject(flags)) throw new Error("read hidden is not an object")
  return keys.flatMap(({ name }) => {
    if (!Object.hasOwn(flags, name) || flags[name] === false) return []
    if (flags[name] !== true) throw new Error("read hidden is not a flag")
    return [name]
  })
}

/**
 * Групи плану з їхніми рівнями. Рівень — лише за числом `GROUPING(…)` рядка, і
 * колонки ключів, яких рівень не має, з ключа йдуть геть: їхній `NULL` не
 * значення. Кількість групи точна, без межі лічильника списку; ключ і суми
 * судить суворий `decodeGroup` T0, як відповідь у клієнта.
 */
function decodeGroups(
  target: ReadTarget,
  { keys, sums, levels, max }: GroupsShape,
  rows: readonly Record<string, unknown>[]
):
  | {
      level: GroupLevel
      group: ReadGroup
      place?: string
      hidden?: readonly string[]
    }[]
  | { error: CommandError } {
  if (rows.length > max) {
    const { error } = invalid(
      "groupBy",
      "structural",
      LIMIT_REASONS.tooManyGroups
    )
    return { error: withObject(error, target) }
  }
  return rows.map((row) => {
    // Один рівень оператор не називає: він — увесь ключ.
    const level =
      levels.length === 1
        ? levels[0]
        : levels.find((l) => l.grouping === row.level)
    if (level === undefined) throw new Error("read level is not in the plan")
    const collapsed = keys
      .filter((key) => !level.keys.includes(key))
      .flatMap(columnsOf)
    const raw = parse(textOf(row.key, "key"))
    const key = isPlainObject(raw)
      ? Object.fromEntries(
          Object.entries(raw).filter(([column]) => !collapsed.includes(column))
        )
      : raw
    const group = decodeGroup(level.keys, sums, {
      key,
      count: decodeSafeInteger(row.n),
      ...(sums.length === 0 ? {} : { sum: parse(textOf(row.sum, "sum")) }),
    } as WireReadGroup)
    return {
      level,
      group,
      ...(row.place === undefined ? {} : { place: textOf(row.place, "place") }),
      ...(row.hidden === undefined
        ? {}
        : {
            hidden: hiddenKeys(parse(textOf(row.hidden, "hidden")), level.keys),
          }),
    }
  })
}

function groupsResult(
  target: ReadTarget,
  shape: GroupsShape,
  rows: readonly Record<string, unknown>[]
): ReadGroups | { error: CommandError } {
  const groups = decodeGroups(target, shape, rows)
  return "error" in groups
    ? groups
    : { groups: groups.map(({ group }) => group) }
}

/**
 * One row of a groups plan with levels. `level` names the attributes the row
 * is grouped by, in the order of `groupBy`; `key` holds exactly them, so a
 * `null` there is an empty value. Sums are decimal text, `null` without values;
 * with `values` of {@link GroupLevels} they stand here instead, by their names.
 */
export interface LevelGroup {
  /** Names of its groups ({@link groupName}); the keys of `key` too. */
  level: readonly string[]
  key: ReadGroup["key"]
  /**
   * The folded rows in the group; a balance held to one document counts the
   * rows of that document only.
   */
  count: number
  /**
   * Where the document stands in time, as text that sorts byte by byte: rows of
   * different statements compare by it too.
   */
  place?: string
  /**
   * Names of its groups through a reference whose row the reader may not see:
   * `null` there is no value.
   */
  hidden?: readonly string[]
  sum?: Record<string, string | null>
}

/**
 * Runs a plan of {@link prepareRegisterLevels} in the caller's transaction;
 * more rows than its `max` are an `error`. Throws like {@link executeRead},
 * also on a level the plan does not have.
 */
export async function executeLevels(
  target: ReadTarget,
  { statement, groups: shape }: GroupsPlan,
  run: ReadStatementRunner
): Promise<LevelGroup[] | { error: CommandError }> {
  const groups = decodeGroups(target, shape, await run(statement, target))
  if ("error" in groups) return groups
  return groups.map(({ level, group: { key, count, sum }, place, hidden }) => ({
    level: level.keys.map((attribute) => attribute.name),
    key,
    count,
    ...(place === undefined ? {} : { place }),
    ...(hidden === undefined ? {} : { hidden }),
    ...(sum === undefined
      ? {}
      : {
          sum: Object.fromEntries(
            Object.entries(sum).map(([name, value]) => [
              name,
              // Сума цілих декодована як `bigint`: назад — той самий текст.
              value === null ? null : String(value),
            ])
          ),
        }),
  }))
}

function countResult(
  plan: ReadPlan,
  rows: readonly Record<string, unknown>[]
): ReadPartValue {
  // `count(*)` — `bigint`, драйвер віддає його текстом.
  const n = rows[0]?.n
  const count = typeof n === "string" && INTEGER_TEXT.test(n) ? Number(n) : n
  if (
    rows.length !== 1 ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count)
  ) {
    throw new Error("read count is not an integer")
  }
  return plan.uncapped !== true && count > READ_COUNT_CAP
    ? { count: READ_COUNT_CAP, capped: true }
    : { count }
}

/**
 * Результат читання джерела регістра: лічильник — тим самим правилом, що й
 * об'єкта; рядок — суворим декодером колонок джерела (як рядок читання для
 * контролю): значення поза каталогом — аномалія, а не мовчазний пропуск.
 */
function sourceResult(
  plan: ReadPlan,
  rows: readonly Record<string, unknown>[]
): ReadPartValue {
  if (plan.result === "count") return countResult(plan, rows)
  const columns = plan.columns
  if (plan.result !== "rows" || columns === undefined) {
    throw new Error("read of a register has no source columns")
  }
  return {
    rows: rows.map((r) => {
      const raw = parse(textOf(r.row, "row"))
      if (!isPlainObject(raw)) throw new Error("read row is not an object")
      return decodeValues(columns, raw, { strict: true })
    }),
  }
}

function readResult(
  object: RuntimeObject,
  plan: ReadPlan,
  rows: readonly Record<string, unknown>[],
  known: number
): ReadPartValue | { error: CommandError } {
  if (plan.result === "count") return countResult(plan, rows)
  const sections = plan.sections ?? []
  if (plan.result === "lines") {
    // Невидимий власник «ТЧ власника» — порожня відповідь без версії.
    const [row] = rows
    if (rows.length > 1) throw new Error("read lines answered several rows")
    if (row === undefined) return { rows: [] }
    const decoded = decodeSections(object, sections, row.tabular)
    if ("error" in decoded) return decoded
    // Рядки ТЧ декодує той самий `decodeRow`, що й картку: власник без голови.
    const { tabularSections } = decodeReadRow(object, "{}", decoded.wire) as {
      tabularSections: Record<string, Record<string, unknown>[]>
    }
    const version = row.owner_version
    return {
      rows: tabularSections[sections[0]!.name]!,
      ...(version === null || version === undefined
        ? {}
        : { ownerVersion: decodeSafeInteger(version) }),
    }
  }
  // Картка з ТЧ `known` не має (known-form), тож маркер буває лише без ТЧ.
  if (sections.length === 0) {
    return {
      rows: rows.map((r) =>
        decodeReadRowOrMarker(object, textOf(r.row, "row"), known)
      ),
    }
  }
  const out: Record<string, unknown>[] = []
  for (const row of rows) {
    const decoded = decodeSections(object, sections, row.tabular)
    if ("error" in decoded) return decoded
    out.push(decodeReadRow(object, textOf(row.row, "row"), decoded.wire))
  }
  return { rows: out }
}

// `disposed` — суто клієнтська причина: сервер ніколи її не несе, тож issue з
// нею не має вважатися межею й витісняти справжню причину.
const LIMIT_REASON_VALUES: ReadonlySet<string> = new Set(
  Object.values(LIMIT_REASONS).filter(
    (reason) => reason !== LIMIT_REASONS.disposed
  )
)

const reasonOf = (issue: z.core.$ZodIssue): string | undefined => {
  const reason = (issue as { params?: { reason?: unknown } }).params?.reason
  return typeof reason === "string" ? reason : undefined
}

// Ключі-розрізнювачі літеральних гілок об'єднань схем рантайму: гілку відкидає
// лише хибний літерал одного з них. Перелік явний, а не «`invalid_value` на
// першому сегменті»: нове об'єднання з літералом під іншим ключем не змінює
// вибору, а свій розрізнювач його автор вписує сюди разом із тестом-стражем.
// `new` — ціль запиту `fill`: новий запис чи наявний рядок.
export const UNION_DISCRIMINATORS: ReadonlySet<PropertyKey> = new Set([
  "type",
  "new",
])

// Issue об'єднання (`invalid_union`) ховає помилки гілок у `errors` з шляхами
// відносно самого об'єднання. Розгортаємо їх у плоский список листків: шлях
// кожного дістає префікс шляху об'єднання, бо відмова називає поле входу, а не
// місце в гілці. Гілку, що не збіглася з дискримінатором (`invalid_value` на
// ключі з `UNION_DISCRIMINATORS` одним сегментом від кореня гілки), відкидаємо: відправник
// мав на увазі іншу форму, і її issue лише ховали б справжню відмову. Так само
// відкидаємо гілку, що забороняє наявне поле (`z.never()` — `operation` чи
// `batch` запиту `run`): пакет інакше звітував би відсутню `operation`. Якщо
// відкинуто всі гілки, лишаємо всі.
const withPath = (
  issue: z.core.$ZodIssue,
  prefix: readonly PropertyKey[]
): z.core.$ZodIssue =>
  prefix.length === 0 ? issue : { ...issue, path: [...prefix, ...issue.path] }

const leavesOf = (
  issues: readonly z.core.$ZodIssue[],
  prefix: readonly PropertyKey[]
): z.core.$ZodIssue[] =>
  issues.flatMap((issue) => {
    if (issue.code !== "invalid_union" || issue.errors.length === 0) {
      return [withPath(issue, prefix)]
    }
    const root = [...prefix, ...issue.path]
    const branches = issue.errors.map((branch) => ({
      leaves: leavesOf(branch, root),
      // Заборонене поле — лише власна issue гілки: `never` вкладеного
      // об'єднання відкидає його гілку, а не зовнішню.
      forbids: branch.some(
        (own) =>
          own.code === "invalid_type" &&
          own.expected === "never" &&
          own.path.length === 1
      ),
    }))
    const matched = branches.filter(
      ({ leaves, forbids }) =>
        !forbids &&
        !leaves.some(
          (leaf) =>
            leaf.code === "invalid_value" &&
            leaf.path.length === root.length + 1 &&
            UNION_DISCRIMINATORS.has(leaf.path[root.length]!)
        )
    )
    const kept = (matched.length > 0 ? matched : branches).flatMap(
      (branch) => branch.leaves
    )
    return kept.length > 0 ? kept : [withPath(issue, prefix)]
  })

/**
 * The issue a refusal reports, with its path from the parsed root. Branches
 * of a union are searched in order, those that failed on their discriminator
 * left out: the first issue whose `params.reason` is a limit reason, else the
 * first with any reason, else the first issue.
 */
export function decidingIssue(error: z.ZodError): z.core.$ZodIssue | undefined {
  // Причина межі важливіша за порядок: issue сусідніх полів не мають ховати,
  // що вхід завеликий. Порядок гілок у схемі фіксований, тож вибір
  // детермінований. Без причини лишається перша issue, як і до розгортання.
  const all = leavesOf(error.issues, [])
  return (
    all.find((issue) => LIMIT_REASON_VALUES.has(reasonOf(issue) ?? "")) ??
    all.find((issue) => reasonOf(issue) !== undefined) ??
    all[0]
  )
}

/**
 * Шлях відмови схеми операції — одна форма для логічного шару й конверта
 * (читання даних «Дві форми»): перший сегмент шляху ТЧ — сама ТЧ, тож
 * структурний `tabularSections` прибирається, лише коли за ним щось лишається
 * (хибний сам контейнер зберігає шлях). Хибний ключ запису `tabularSections`
 * форми передачі (`invalid_key`, не UUID ТЧ) сегмент зберігає: без нього шлях
 * `<ключ>` виглядав би полем шапки. Шлях — від операції: індекс операції пакета
 * викликач відрізає сам і повертає, коли `object` назвати не може.
 */
export function operationRefusalPath(
  path: readonly PropertyKey[],
  issue?: z.core.$ZodIssue
): string[] {
  const segments = path.map(String)
  return segments[0] === "tabularSections" &&
    segments.length > 1 &&
    issue?.code !== "invalid_key"
    ? segments.slice(1)
    : segments
}

/** The `params.reason` of the first Zod issue that carries one. */
export function issueReason(error: z.ZodError): string | undefined {
  const issue = decidingIssue(error)
  return issue === undefined ? undefined : reasonOf(issue)
}

/** Схема кожного входу одна на процес: складати її на кожне читання дорого. */
const schemas = new Map<ReadLimits, typeof readQuerySchema>([
  [READ_LIMITS, readQuerySchema],
])
function schemaOf(limits: ReadLimits): typeof readQuerySchema {
  const schema = schemas.get(limits) ?? readQuerySchemaOf(limits)
  schemas.set(limits, schema)
  return schema
}

/**
 * Checks a read query, and the rows it knows when it is a part of a `read`
 * request, against the catalog and builds its plan; every failure is
 * `command.invalid` before the database. `known` is allowed only where
 * `knownFormAllowed` allows it, else `reason: "known-form"`. `object` — the
 * read target: a catalog object or, for a register form, the register.
 * `limits` are the bounds of the entrance: a hook reads longer lists and more
 * groups than a request over the network. `role` — who reads: a field through
 * references that the role has no right to read is hidden, and its table stays
 * out of the statement.
 */
export function prepareRead(
  catalog: RuntimeCatalog,
  query: unknown,
  known?: unknown,
  limits: ReadLimits = READ_LIMITS,
  role: ReadRole = "user"
): { object: ReadTarget; plan: ReadPlan } | { error: CommandError } {
  let parsed: ReturnType<typeof readQuerySchema.safeParse>
  try {
    parsed = schemaOf(limits).safeParse(query)
  } catch {
    // Геттер, що кидає, чи відкликаний `Proxy` у запиті.
    return { error: { code: "command.invalid" } }
  }
  if (!parsed.success)
    return { error: readRefusal(catalog, query, parsed.error) }
  if ("register" in parsed.data) {
    return prepareRegisterRead(catalog, parsed.data, known, limits)
  }
  const object = objectOf(catalog, parsed.data.object)
  // Невідомий об'єкт — виняток правила `object`: прив'язати шлях нема до чого.
  if (object === undefined) {
    return {
      error: {
        code: "command.invalid",
        path: "object",
        pathKind: "structural",
      },
    }
  }
  const versions = checkKnown(parsed.data, known)
  if (versions !== undefined && "error" in versions) {
    return { error: withObject(versions.error, object) }
  }
  const plan = buildReadPlan(
    catalog,
    object,
    parsed.data,
    versions,
    limits,
    role
  )
  // Шляхи будівника й фільтра — відносно об'єкта запиту.
  return "error" in plan
    ? { error: withObject(plan.error, object) }
    : { object, plan }
}

/**
 * Читання регістра: регістр — запис розділу `registers` каталогу; невідомий —
 * `command.invalid` зі шляхом `register`, як невідомий об'єкт. Помилки
 * будівника несуть `object` — посилання регістра, шлях — відносно джерела.
 */
function prepareRegisterRead(
  catalog: RuntimeCatalog,
  query: RegisterReadQuery,
  known: unknown,
  limits: ReadLimits
): { object: RuntimeRegister; plan: ReadPlan } | { error: CommandError } {
  const register = registerOf(catalog, query.register)
  if (register === undefined) return invalid("register", "structural")
  // Форма регістра `known` не має (`knownFormAllowed`): відмова `known-form`.
  const versions = checkKnown(query, known)
  if (versions !== undefined && "error" in versions) {
    return { error: withObject(versions.error, register) }
  }
  const plan = buildRegisterPlan(catalog, register, query, limits)
  return "error" in plan
    ? { error: withObject(plan.error, register) }
    : { object: register, plan }
}

/** Groups of a register source with levels: `source` and `where` of a read. */
export type RegisterLevelsQuery = Omit<
  Extract<RegisterReadQuery, { groupBy: unknown }>,
  "groupBy"
> &
  GroupLevels & {
    groupBy: readonly GroupBy[]
    narrow?: SourceNarrowing
    /**
     * Folds the rows of the source once, before the levels; its balances run
     * over time and need `values`.
     */
    fold: LevelsFold
    /**
     * Attributes that references lead to from dimensions; `groupBy` and `where`
     * name them by the name of their `attribute`.
     */
    through?: readonly LevelsThrough[]
  }

/** Частини відбору за місцем, де їх судять ({@link splitFilter}). */
interface LevelsFilter {
  source?: Filter
  joined?: Filter
  computed?: Filter
}

/**
 * Умова, яку судять до згортання, після з'єднань і після значень із коду. Лише
 * гілки верхнього «і» діляться: `or` чи `not` з полем через посилання має зміст
 * тільки цілим.
 */
function splitFilter(
  filter: Filter | undefined,
  through: readonly LevelsThrough[]
): LevelsFilter {
  if (filter === undefined) return {}
  const names = (tree: Filter, of: readonly LevelsThrough[]) =>
    conditionLeaves<FilterCondition>(tree, "").some(({ leaf }) =>
      of.some(({ attribute }) => attribute.name === leaf.attribute)
    )
  const coded = through.filter((one) => one.computed !== undefined)
  const isJoined = (tree: Filter) => names(tree, through)
  const isComputed = (tree: Filter) => names(tree, coded)
  if (!isJoined(filter)) return { source: filter }
  const branches = (tree: Filter): Filter[] =>
    "and" in tree ? tree.and.flatMap(branches) : [tree]
  const all = (trees: Filter[]) =>
    trees.length <= 1 ? trees[0] : { and: trees }
  const source = all(branches(filter).filter((tree) => !isJoined(tree)))
  const after = branches(filter).filter(isJoined)
  const joined = all(after.filter((tree) => !isComputed(tree)))
  const computed = all(after.filter(isComputed))
  return {
    ...(source === undefined ? {} : { source }),
    ...(joined === undefined ? {} : { joined }),
    ...(computed === undefined ? {} : { computed }),
  }
}

/**
 * The rows of a register source folded once, joined and filtered, and the columns
 * a plan over them may name: one way for the numbers and for the objects the code
 * of the application is asked about.
 */
function levelSelection(
  catalog: RuntimeCatalog,
  register: RuntimeRegister,
  query: Pick<
    RegisterLevelsQuery,
    | "source"
    | "narrow"
    | "groupBy"
    | "rowGroups"
    | "max"
    | "recorder"
    | "fold"
    | "through"
  >,
  { source: where, joined, computed }: LevelsFilter,
  closingSource: LevelsClosing | undefined,
  bind: ReturnType<typeof binder>["bind"]
):
  | { rows: LevelRows; filterColumns: ReadonlyMap<string, FilterColumn> }
  | { error: CommandError } {
  const select = (source: Parameters<typeof registerSelection>[2]["source"]) =>
    registerSelection(
      catalog,
      register,
      {
        source,
        rows: true,
        ...(where === undefined ? {} : { where }),
        ...(query.narrow === undefined ? {} : { narrow: query.narrow }),
      },
      bind
    )
  const selection = select(query.source)
  if ("error" in selection) return selection
  const through = shortThrough(
    query.through ?? [],
    [...selection.filterColumns.values()].flatMap(({ column, attribute }) =>
      attribute === undefined ? [column] : columnsOf(attribute)
    )
  )
  const filterColumns = new Map([
    ...selection.filterColumns,
    ...[...attributeColumns(through.map(({ attribute }) => attribute))].map(
      ([name, column]): [string, FilterColumn] => [
        name,
        { ...column, hidden: hiddenColumn(column.attribute!) },
      ]
    ),
  ])
  const later = [joined, computed, ...query.groupBy.map((group) => group.where)]
  for (const { leaf } of later.flatMap((filter) =>
    filter === undefined
      ? []
      : conditionLeaves<FilterCondition>(filter, "where")
  )) {
    const column = filterColumns.get(leaf.attribute)
    if (column === undefined) return invalid("where", "structural")
    if (
      column.hidden === undefined &&
      !columnsOf(column.attribute!).every((c) => selection.key.includes(c))
    )
      throw new Error("a filter over ungrouped rows names a column off the key")
  }
  const closing =
    closingSource === undefined ? undefined : select(closingSource)
  if (closing !== undefined && "error" in closing) return closing
  const rows = levelRows(
    { ...query, through },
    filterColumns,
    selection,
    closing,
    joined,
    bind,
    computed
  )
  return { rows, filterColumns }
}

/**
 * The groups plan of a register source with several levels in one statement:
 * the same selection and the same rules of `groupBy` and `sum` as a read, run
 * by {@link executeLevels}. Only the server calls it: a request has neither
 * levels nor `narrow`. The rows are those of the ungrouped twin of the virtual
 * table, and the balances of `fold` are a second read of the same register,
 * under the same `where` and `narrow`. A reference is joined to the visible rows
 * of its target once, after both reads are folded; the branches of `where` that
 * name an attribute of `through` are judged there, for both reads at once.
 * Throws on a level outside `groupBy`, a repeated level, a `groupBy` attribute
 * no level has and a filter over ungrouped rows by a column off the key.
 */
export function prepareRegisterLevels(
  catalog: RuntimeCatalog,
  query: RegisterLevelsQuery
): { object: RuntimeRegister; plan: GroupsPlan } | { error: CommandError } {
  const register = registerOf(catalog, query.register)
  if (register === undefined) return invalid("register", "structural")
  const binding = binder()
  const selected = levelSelection(
    catalog,
    register,
    query,
    splitFilter(query.where, query.through ?? []),
    query.fold.balance?.source,
    binding.bind
  )
  if ("error" in selected)
    return { error: withObject(selected.error, register) }
  const { rows, filterColumns } = selected
  const plan = groupsPlan(query, rows.from, "", filterColumns, binding, {
    ...query,
    rows,
  })
  return "error" in plan
    ? { error: withObject(plan.error, register) }
    : { object: register, plan }
}

/** Where one part of a report takes the objects of a field computed by code. */
export interface LevelsObjects extends Pick<
  RegisterLevelsQuery,
  "source" | "where" | "narrow" | "through"
> {
  /** The balance beside the source, when the part shows one. */
  closing?: LevelsClosing
}

/**
 * The statement of the objects the code of the application is asked about: `id` of
 * every row the reader sees that the attribute `of` of `through` leads to in any
 * of `parts`, once, at most one more than `max`. The rows are those of the numbers
 * ({@link prepareRegisterLevels}) before a value of the code is needed: without
 * the branches of `where` that name one, and also where the sums come to zero.
 */
export function prepareLevelObjects(
  catalog: RuntimeCatalog,
  {
    register: ref,
    parts,
    of,
    max,
  }: {
    register: RegisterLevelsQuery["register"]
    parts: readonly LevelsObjects[]
    of: string
    max: number
  }
):
  | { object: RuntimeRegister; statement: ReadStatement }
  | { error: CommandError } {
  const register = registerOf(catalog, ref)
  if (register === undefined) return invalid("register", "structural")
  const { params, bind } = binder()
  const objects: string[] = []
  for (const { closing, where, ...part } of parts) {
    const through = part.through ?? []
    const filter = splitFilter(where, through)
    delete filter.computed
    const query = {
      ...part,
      ...{ groupBy: [{ attribute: of }], fold: { measures: [] }, max },
    }
    const selected = levelSelection(
      catalog,
      register,
      query,
      filter,
      closing,
      bind
    )
    if ("error" in selected)
      return { error: withObject(selected.error, register) }
    const { rows, filterColumns } = selected
    objects.push(
      `SELECT t.${ident(filterColumns.get(of)!.column)} AS id FROM ${rows.from}`
    )
  }
  return {
    object: register,
    statement: {
      text: `SELECT DISTINCT t.id::text AS id FROM (${objects.join(" UNION ALL ")}) t WHERE t.id IS NOT NULL LIMIT ${bind(String(max + 1))}`,
      params,
    },
  }
}

/**
 * The statement of the earliest value of `moment`, a column of the source, over
 * the ungrouped rows of a register source: one row with the text of the moment,
 * as `utcText`, or `null` when no row passes. The same selection as in
 * {@link prepareRegisterLevels}, so a reader and a narrowing hide the same rows.
 */
export function prepareEarliestMoment(
  catalog: RuntimeCatalog,
  {
    register: ref,
    moment,
    ...query
  }: Pick<RegisterLevelsQuery, "register" | "source" | "where" | "narrow"> & {
    moment: string
  }
):
  | { object: RuntimeRegister; statement: ReadStatement }
  | { error: CommandError } {
  const register = registerOf(catalog, ref)
  if (register === undefined) return invalid("register", "structural")
  const { params, bind } = binder()
  // Рядки без згортання: функція зі згортанням відкинула б документ, чиї рухи
  // дали нуль, а у відрізку він є.
  const selection = registerSelection(
    catalog,
    register,
    { ...query, rows: true },
    bind
  )
  if ("error" in selection)
    return { error: withObject(selection.error, register) }
  const { from, where } = selection
  const earliest = utcText(`pg_catalog.min(t.${ident(moment)})`)
  return {
    object: register,
    statement: {
      text: `SELECT ${earliest} AS moment FROM ${from}${where}`,
      params,
    },
  }
}

/**
 * `known` частини: спершу форма запиту (як препроцесор конверта), потім
 * сама схема. Будівник пише ключі й версії в текст масиву, тож без цієї
 * перевірки до бази не йде нічого.
 */
function checkKnown(
  query: ServerReadQuery,
  known: unknown
): KnownVersions | { error: CommandError } | undefined {
  if (known === undefined) return undefined
  if (!knownFormAllowed(query))
    return invalid("known", "structural", "known-form")
  let parsed: ReturnType<typeof knownSchema.safeParse>
  try {
    parsed = knownSchema.safeParse(known)
  } catch {
    return invalid("known", "structural")
  }
  if (parsed.success) return parsed.data
  const path = (decidingIssue(parsed.error)?.path ?? []).map(String)
  return invalid(
    ["known", ...path].join("."),
    "structural",
    issueReason(parsed.error)
  )
}

const objectOf = (
  catalog: RuntimeCatalog,
  ref: { kind: string; name: string }
): RuntimeObject | undefined =>
  catalog.objects.find((o) => o.kind === ref.kind && o.name === ref.name)

const registerOf = (
  catalog: RuntimeCatalog,
  ref: { kind: string; name: string }
): RuntimeRegister | undefined =>
  catalog.registers?.find((r) => r.kind === ref.kind && r.name === ref.name)

/**
 * Відмова схеми запиту: `object` — лише коли сирий `object` відомий каталогу
 * (читання — у `try`: геттер чи `Proxy` може кинути). Ключ картки `{ object,
 * id }` у шляху — `keyName` об'єкта (читання даних «Дві форми»): структурне
 * `id` на дроті не відрізнити від колонки ключа `id`.
 */
function readRefusal(
  catalog: RuntimeCatalog,
  query: unknown,
  error: z.ZodError
): CommandError {
  const reason = issueReason(error)
  const segments = (decidingIssue(error)?.path ?? []).map(String)
  let object: ReadTarget | undefined
  try {
    const raw = query as { object?: unknown; register?: unknown } | null
    // Форму регістра обирає ключ `register` (як `formIndex`): її відмова
    // називає регістр, а не об'єкт.
    if (raw !== null && typeof raw === "object" && "register" in raw) {
      const ref = metadataRefSchema.safeParse(raw.register)
      object = ref.success ? registerOf(catalog, ref.data) : undefined
    } else {
      const ref = metadataRefSchema.safeParse(raw?.object)
      object = ref.success ? objectOf(catalog, ref.data) : undefined
    }
  } catch {
    object = undefined
  }
  if (object !== undefined && !isRegister(object) && segments[0] === "id") {
    segments[0] = object.keyName
  }
  // Шлях Zod-відмови запиту — голови запиту: структурний, навіть коли
  // реквізит об'єкта називається так само.
  const base: CommandError = {
    code: "command.invalid",
    ...(reason === undefined ? {} : { reason }),
  }
  const refusal: CommandError =
    segments.length === 0
      ? base
      : { ...base, path: segments.join("."), pathKind: "structural" }
  return object === undefined ? refusal : withObject(refusal, object)
}
