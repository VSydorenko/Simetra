import {
  dollarTag,
  emptyNumberSql,
  findStyleFreeColumn,
  NUMBERS,
  NUMBERS_TABLE,
  numberedTables,
  numberExhausts,
  REGISTRY_LIST,
  registerKeyContracts,
  registrySelect,
  registrySourceOf,
  requiredCheckNames,
  sqlLiteral,
  type CompiledModel,
  type FolderContract,
  type SqlParser,
} from "simetra/compiler"
import {
  isObjectTable,
  quoteIdent,
  tabularParentColumn,
  type CatalogColumn,
  type CatalogModel,
  type CatalogTable,
} from "simetra/model"
import { expressionColumns, folderStructure } from "./backfill"
import {
  columnFactKey,
  computeSql,
  fillTable,
  missingJoin,
  qualified,
  rowsWithJoins,
  sameList,
  valuesSql,
  wrapped,
  writtenTables,
  type ColumnTakers,
  type ComputedColumn,
  type GroupMove,
  type GroupTable,
  type OwnType,
} from "./group-move"
import { ApplyDbError, type ApplyTransaction } from "./port"
import { castExpression } from "./promotion/data"
import { DATA_SETTINGS, withLocalSettings } from "./settings"
import { folderStructureFrom, type PlanStep } from "./steps"
import { tableKey } from "./table-key"

/**
 * Звірка рядків групи (спека промоції §8.2): перевірки виводяться з бажаного
 * каталогу, а не з переліку випадків. Кожна читає майбутній рядок — стару
 * таблицю, обчислені значення, скоуп майбутнього власника й типові значення
 * колонок, які додасть двигун, — тож вада видна до зміни бази.
 */

export const ROW_CHECK_KINDS = [
  "loss",
  "unfit",
  "empty",
  "duplicate",
  "missingJoin",
  "missingReference",
  "violation",
] as const

/** Одна перевірка. Лише форма бази, без рядків: її несе артефакт плану. */
export interface RowCheck {
  kind: (typeof ROW_CHECK_KINDS)[number]
  /** Таблиця рядків у назві цілі. */
  table: { schema: string; name: string }
  /** Реквізити — нові фізичні колонки. */
  columns: string[]
  /** Обмеження чи індекс бажаного стану, а для з'єднання — його псевдонім. */
  rule?: string
  /** Період регістра: до чого вираз опису має його обрізати. */
  period?: { periodicity: string; timezone: string }
  /** Довжина номера, у яку не вміщається наступний. */
  length?: number
  /** Налаштування запиту — ті самі, що в кроку групи (`groupStepSettings`). */
  data: NonNullable<PlanStep["data"]>
  /** Рядки `RowFinding` після кроків обчислення групи. */
  sql: string
  /**
   * Та сама звірка без тимчасових таблиць — для людини. `null` — «не
   * вміщається»: вираз падає на першому такому рядку.
   */
  rest: string | null
}

/**
 * Рядок, який знайшла перевірка: ключ і старі значення за реквізитами. У
 * прикладах репетиції значення — текст бази чи `null`.
 */
export type RowFinding = {
  key: Record<string, unknown>
  was: Record<string, unknown>
}

/**
 * З чим людина може погодитись (спека промоції §8.3): оригінал лишається у
 * відкладеній колонці. Решта видів потребує виправлення.
 */
export const LOSS_KINDS = [
  "loss",
  "missingJoin",
] as const satisfies readonly (typeof ROW_CHECK_KINDS)[number][]

/**
 * Що перехід міняє з волі розробника (спека промоції §8.1, підсумок). Окремо
 * від `ROW_CHECK_KINDS`: усе, чого немає в `LOSS_KINDS`, спиняє репетицію.
 */
export const INFO_KINDS = ["changed", "unnumbered", "renumbered"] as const

/** Запит «до відома»: його виконує лише репетиція, під `DATA_SETTINGS`. */
export interface InfoCheck extends Pick<RowCheck, "table" | "columns" | "sql"> {
  kind: (typeof INFO_KINDS)[number]
  /** Об'єкт-власник рядків ТЧ: тоді рядок списку — власник, а не рядок. */
  owner?: string
  /** Той самий запит без тимчасових таблиць — для людини. */
  rest: string
}

/** Відповідь запиту «до відома». */
export interface RowInfo extends Pick<InfoCheck, "kind" | "columns" | "owner"> {
  schema: string
  table: string
  /** Повна кількість або SQLSTATE запиту, який не виконався. */
  rows: number | { failed: string }
  examples: RowFinding[]
}

/** Скільки рядків назвала перевірка: без жодного значення й ключа. */
export interface RowCount {
  kind: RowCheck["kind"]
  /** Таблиця рядків у назві цілі. */
  schema: string
  table: string
  columns: string[]
  rule?: string
  rows: number
}

/**
 * Список звірки — лише для результату репетиції: приклади несуть значення й
 * ключі рядків, тож ні діагностика, ні звіт його не беруть.
 */
export interface RowFindings {
  /** Таблиці групи без рядків: «не перевірено», а не «вад немає». */
  notChecked: { schema: string; table: string }[]
  findings: (RowCount &
    Pick<RowCheck, "period" | "length"> & {
      /** Перші рядки за ключем; кількість `rows` — повна. */
      examples: RowFinding[]
    })[]
  /** Не вади: ні згоди, ні місця у звіті не мають. Поза репетицією порожньо. */
  info: RowInfo[]
}

export interface GroupRows {
  checks: RowCheck[]
  info: InfoCheck[]
  /**
   * Обчислення по одному рядку замість кроків, коли ті впали на даних: збійне
   * значення стає `NULL` і лишається в `u`, решта звірки йде далі.
   */
  byRow: string[]
}

type TableAt = { schema: string; name: string }

const isAt =
  (at: TableAt) =>
  (t: TableAt): boolean =>
    t.schema === at.schema && t.name === at.name

/** Об'єкт `назва → значення` для показу рядка. */
const shown = (entries: readonly (readonly [string, string])[]): string =>
  `pg_catalog.jsonb_build_object(${entries.map(([name, value]) => `${sqlLiteral(name)}, ${value}`).join(", ")})`

const equal = (left: string, right: string): string =>
  `${left} OPERATOR(pg_catalog.=) ${right}`

const present = (columns: readonly string[]): string =>
  columns.map((c) => `f.${quoteIdent(c)} IS NOT NULL`).join(" AND ")

/**
 * Чи всі ці значення вмістились. Один булів вираз, а не по `IS NULL` на
 * колонку: статистики тимчасова таблиця не має, кожен `IS NULL` планувальник
 * оцінив би в пів відсотка, і два разом дали б «один рядок» та вкладений цикл.
 */
const isFit = (columns: readonly string[]): string =>
  `NOT coalesce(pg_catalog.jsonb_exists_any(d.u, ARRAY[${columns.map(sqlLiteral).join(", ")}]), false)`

const expectTable = (
  tables: readonly CatalogTable[],
  at: TableAt
): CatalogTable => {
  const table = tables.find(isAt(at))
  if (table === undefined)
    throw new Error(`group rows: no desired table ${at.schema}.${at.name}`)
  return table
}

/** Колонки таблиці, які читає вираз бажаного стану. */
function readsOf(
  expression: string,
  table: CatalogTable,
  parse: SqlParser
): string[] {
  const names = expressionColumns(expression, parse)
  if (names === undefined)
    throw new Error(`group rows: expression does not parse: ${expression}`)
  return table.columns.map((c) => c.name).filter((c) => names.includes(c))
}

/**
 * Чи таблицю веде модель. Таблиць провайдера каталог не несе ні на цілі, ні в
 * бажаному стані: відсутність на цілі ще не робить таблицю новою.
 */
const isModelled = (
  at: TableAt,
  p: { desired: Pick<CatalogModel, "tables"> }
): boolean => p.desired.tables.some(isAt(at))

/**
 * Таблиця бажаного стану, як вона є на цілі. `undefined` — її створює цей самий
 * план, хоч би вона й узяла назву, яку звільняє група. Про таблицю поза моделлю
 * (`isModelled`) питати не можна: порожньою її назвати нічим.
 */
function onTarget(
  at: TableAt,
  p: {
    move: GroupMove
    live: Pick<CatalogModel, "tables">
    desired: Pick<CatalogModel, "tables">
  }
): { live: CatalogTable; moved?: GroupTable } | undefined {
  if (!isModelled(at, p))
    throw new Error(
      `group rows: ${at.schema}.${at.name} is outside the desired state`
    )
  const moved = p.move.tables.find((t) =>
    isAt(at)({ schema: t.schema, name: t.to })
  )
  const from = { schema: at.schema, name: moved?.from ?? at.name }
  const freed =
    moved === undefined &&
    p.move.tables.some((t) => isAt(at)({ schema: t.schema, name: t.from }))
  const live = freed ? undefined : p.live.tables.find(isAt(from))
  return live === undefined
    ? undefined
    : { live, ...(moved === undefined ? {} : { moved }) }
}

/** Колонка майбутнього рядка: значення й старе значення. */
interface FutureColumn {
  value: string
  was?: string
}

/**
 * Майбутні рядки таблиці бажаного стану — підзапит із названими колонками.
 * `finding` додає ключ і старі значення. `undefined` — таблицю створює цей
 * самий план: вона порожня, і запиту до неї немає.
 */
export type FutureRows = (
  at: TableAt,
  columns: readonly string[],
  finding?: true
) => string | undefined

/**
 * Джерело майбутніх рядків. Відповідність назв — параметр `move`: повернення
 * назад звіряє в інший бік. Таблиця поза групою читається живою. `values` —
 * звідки обчислені значення: з тимчасових таблиць кроків чи з самого виразу.
 */
export function futureRows(p: {
  move: GroupMove
  live: Pick<CatalogModel, "tables">
  desired: Pick<CatalogModel, "tables">
  folders: readonly FolderContract[]
  values: "filled" | "inline"
  parse: SqlParser
}): FutureRows {
  const written = writtenTables(p.move)
  const rows: FutureRows = (at, columns, finding) => {
    const found = onTarget(at, p)
    if (found === undefined) return undefined
    const { live, moved } = found
    const desired = expectTable(p.desired.tables, at)
    const of = (name: string): CatalogColumn => {
      const column = desired.columns.find((c) => c.name === name)
      if (column === undefined)
        throw new Error(`group rows: no column ${name} in ${desired.name}`)
      return column
    }
    const stays = (name: string): boolean =>
      moved === undefined && live.columns.some((c) => c.name === name)
    // Вираз генерованої колонки читає нові назви, тож стоїть над рядком
    const generated = columns.filter(
      (c) => of(c).generated !== undefined && !stays(c)
    )
    const stored = [
      ...new Set([
        ...columns.filter((c) => !generated.includes(c)),
        ...generated.flatMap((c) =>
          readsOf(of(c).generated!.expression, desired, p.parse)
        ),
      ]),
    ]

    const n = moved === undefined ? -1 : written.indexOf(moved)
    const scope = moved?.ownerScope
    const taken = (name: string): FutureColumn | undefined => {
      if (moved === undefined)
        return stays(name)
          ? { value: `t.${quoteIdent(name)}`, was: `t.${quoteIdent(name)}` }
          : undefined
      const kept = moved.kept.find((c) => c.to === name)
      if (kept !== undefined) {
        const value = `t.${quoteIdent(kept.from)}`
        return { value, was: value }
      }
      const i = moved.computed.findIndex((c) => c.column === name)
      if (i < 0) return undefined
      return {
        value: `d.v${i + 1}`,
        was: `d.${moved.computed[i]!.own === undefined ? "v" : "r"}${i + 1}`,
      }
    }
    const computed = stored.filter((name) =>
      moved?.computed.some((c) => c.column === name)
    )
    const scoped = scope !== undefined && stored.includes(scope.column)
    const owner = scoped
      ? rows({ schema: scope.owner.schema, name: scope.owner.table }, [
          scope.owner.key,
          scope.owner.column,
        ])
      : undefined
    const column = (name: string): FutureColumn => {
      if (scoped && name === scope.column) {
        const value =
          owner === undefined
            ? `NULL::${scope.type}`
            : `o.${quoteIdent(scope.owner.column)}`
        return { value, was: value }
      }
      return taken(name) ?? added(name)
    }
    /** Типове значення нової колонки: групі довідника план його знімає. */
    const added = (name: string): FutureColumn => {
      const { default: given, type } = of(name)
      const folder = p.folders.find(
        (f) =>
          isAt(at)(f.table) &&
          f.attributes.some((a) => a.columns.includes(name))
      )?.folder
      return {
        value:
          given === undefined || folder === undefined
            ? `(${given ?? "NULL"})::${type}`
            : `CASE WHEN ${column(folder).value} THEN NULL ELSE (${given})::${type} END`,
      }
    }
    const read = stored.map((name) => [name, column(name)] as const)

    const from = [`${qualified(live.schema, live.name)} AS t`]
    if (n >= 0) {
      const source =
        p.values === "filled"
          ? `pg_temp.${fillTable(n)}`
          : wrapped(valuesSql(moved!))
      const on = moved!.key.map((c, i) =>
        equal(`t.${quoteIdent(c)}`, `d.k${i + 1}`)
      )
      from.push(`JOIN ${source} AS d ON ${on.join(" AND ")}`)
    }
    if (owner !== undefined)
      from.push(
        `LEFT JOIN ${owner} AS o ON ${equal(`o.${quoteIdent(scope!.owner.key)}`, taken(scope!.parent)!.value)}`
      )
    const key = moved?.key ?? live.primaryKey?.columns ?? []
    const row = `SELECT ${[
      ...(finding === true
        ? [
            `${shown(key.map((c) => [c, `t.${quoteIdent(c)}`]))} AS simetra_key`,
            `${shown(read.flatMap(([name, c]) => (c.was === undefined ? [] : [[name, c.was]])))} AS simetra_was`,
          ]
        : []),
      ...read.map(([name, c]) => {
        const { collation } = of(name)
        return `${c.value}${collation === undefined ? "" : ` COLLATE ${qualified(collation.schema ?? "pg_catalog", collation.name)}`} AS ${quoteIdent(name)}`
      }),
    ].join(
      ", "
    )} FROM ${from.join(" ")}${computed.length === 0 ? "" : ` WHERE ${isFit(computed)}`}`
    return generated.length === 0
      ? `(${row})`
      : `(SELECT g.*, ${generated.map((c) => `(${of(c).generated!.expression})::${of(c).type} AS ${quoteIdent(c)}`).join(", ")} FROM (${row}) AS g)`
  }
  return rows
}

export interface GroupRowsInput {
  move: GroupMove
  /** Каталог живої цілі. */
  live: Pick<CatalogModel, "tables">
  /** Каталог бажаної тіні: вирази — у формі, яку друкує сама база. */
  desired: Pick<CatalogModel, "tables">
  model: CompiledModel
  /** Об'єкти, чий реєстр номерів перебудовує цей план (`rebuiltNumbering`). */
  renumbered: ReadonlySet<string>
  /** `columnTakers` того самого переходу. */
  takers: ReadonlyMap<string, ColumnTakers>
  parse: SqlParser
}

type RowsSql = (rows: FutureRows, values: (t: GroupTable) => string) => string

/** Перевірка до рендеру: запит будується двічі — для раннера й для людини. */
type Check = Omit<RowCheck, "sql" | "rest" | "table"> & {
  sql: RowsSql
}

/** Перевірки групи й обчислення по одному рядку. */
export function groupRows(p: GroupRowsInput): GroupRows {
  const written = writtenTables(p.move)
  const source = { ...p, folders: p.model.folders }
  const filled = futureRows({ ...source, values: "filled" })
  const inline = futureRows({ ...source, values: "inline" })
  const toRun = (sql: RowsSql): string =>
    sql(filled, (t) => `pg_temp.${fillTable(written.indexOf(t))}`)
  const toShow = (sql: RowsSql): string =>
    sql(inline, (t) => wrapped(valuesSql(t)))
  const render = (at: TableAt, checks: readonly Check[]): RowCheck[] =>
    checks.map(({ sql, ...check }) => ({
      ...check,
      table: { schema: at.schema, name: at.name },
      sql: toRun(sql),
      rest: check.kind === "unfit" ? null : toShow(sql),
    }))
  const periods = new Map(
    registerKeyContracts(p.model).flatMap((r) =>
      r.period === undefined
        ? []
        : [
            [
              `${tableKey(r.table.schema, r.table.name)} ${r.period.constraint}`,
              r.period,
            ] as const,
          ]
    )
  )
  return {
    checks: [
      ...p.move.tables.flatMap((t) => {
        const desired = expectTable(p.desired.tables, {
          schema: t.schema,
          name: t.to,
        })
        return render({ schema: t.schema, name: t.from }, [
          ...valueChecks(t),
          ...emptyChecks(t, desired, p.live),
          ...uniqueChecks(t, desired, p.parse),
          ...numberChecks(t, p),
          ...structureChecks(t, desired, p),
          ...desired.foreignKeys
            .filter(
              (k) =>
                // Рядок без цілі в таблиці провайдера зупинить сама база, коли
                // двигун поставить ключ
                isModelled(
                  { schema: k.references.schema, name: k.references.table },
                  p
                ) && !k.columns.some((c) => isVacant(t, desired, c))
            )
            .map((k) => referenceCheck(desired, k)),
          ...desired.checks.map((c): Check => {
            const period = periods.get(
              `${tableKey(desired.schema, desired.name)} ${c.name}`
            )
            return {
              ...ruleCheck(desired, c, p.parse),
              ...(period === undefined
                ? {}
                : {
                    period: {
                      periodicity: period.periodicity,
                      timezone: period.timezone,
                    },
                  }),
            }
          }),
        ])
      }),
      ...incomingChecks(p).flatMap(({ at, check }) => render(at, [check])),
    ],
    info: p.move.tables.flatMap((t) =>
      infoChecks(t, p).map(({ sql, ...check }) => ({
        ...check,
        table: { schema: t.schema, name: t.from },
        sql: toRun(sql),
        rest: toShow(sql),
      }))
    ),
    byRow: written.flatMap(byRowSql),
  }
}

type Info = Omit<InfoCheck, "sql" | "rest" | "table"> & { sql: RowsSql }

const INTEGER = /^(smallint|integer|bigint)$/
const NUMBER = /^(smallint|integer|bigint|numeric|real|double precision)$/
const STRING = /^(text|character varying|character|bpchar)$/
/** Типи без рівності. */
const INCOMPARABLE = /^(json|xml)(\[\])?$/

/** Чим вираз відрізняється від непорожньої старої колонки. */
function differs(value: string, type: string, was: string, old: string) {
  // Спільне порівняння текстом: правила сортування двох боків можуть різнитись
  const text = (x: string) => `${x}::pg_catalog.text COLLATE pg_catalog."C"`
  if (STRING.test(type) && STRING.test(old))
    return `${text(value)} IS DISTINCT FROM ${text(was)}`
  if (type === old && !INCOMPARABLE.test(type))
    return `${value} IS DISTINCT FROM ${was}`
  // Крізь текст: `19.99` типу `real`, розширене до `float8`, вже не 19.99
  const number = (x: string) => `${x}::pg_catalog.text::pg_catalog.numeric`
  if (NUMBER.test(type) && NUMBER.test(old))
    return `${number(value)} IS DISTINCT FROM ${number(was)}`
  // Різні типи порівняння не мають: видно лише, що значення зникло
  return `${value} IS NULL`
}

/** «До відома» таблиці групи: воля розробника, а не вада. */
function infoChecks(t: GroupTable, p: GroupRowsInput): Info[] {
  const live = expectTable(p.live.tables, { schema: t.schema, name: t.from })
  const bare = (type: string) => type.replace(/\([^)]*\)/, "")
  /** Тип старої колонки; домен — його базовий тип. */
  const typeOf = (name: string): string =>
    bare(
      t.deferred.find((c) => c.from === name)?.type ??
        live.columns.find((c) => c.name === name)!.type
    )
  const withOld = (values: string) =>
    `${values} AS d JOIN ${qualified(t.schema, t.from)} AS t ON ${t.key.map((c, i) => equal(`t.${quoteIdent(c)}`, `d.k${i + 1}`)).join(" AND ")}`
  const taken = live.columns.flatMap(({ name }) => {
    const takers = p.takers.get(columnFactKey(t.schema, t.from, name))
    return takers === undefined ? [] : [{ name, takers }]
  })
  const at = (column: string) =>
    t.computed.findIndex((c) => c.column === column) + 1

  const changes = taken.flatMap(({ name, takers }) =>
    takers.only.map((column): Info => {
      const n = at(column)
      const { own, type } = t.computed[n - 1]!
      const was = `t.${quoteIdent(name)}`
      const value = `d.${own === undefined ? "v" : "r"}${n}`
      return {
        kind: "changed",
        columns: [column],
        sql: (_, values) =>
          `SELECT ${shown(t.key.map((c, i) => [c, `d.k${i + 1}`]))} AS key, ${shown([[column, was]])} AS was FROM ${withOld(values(t))} WHERE ${was} IS NOT NULL AND ${differs(value, bare(own?.type ?? type), was, typeOf(name))} AND ${isFit([column])}`,
      }
    })
  )

  const { model } = p
  const entry = numberedTables(
    model.physical,
    model.contracts.numbering,
    model.objects
  ).find((e) => e.contract.objectId === t.id && e.contract.autonumber)
  const unnumbered = (e: NonNullable<typeof entry>): Info => {
    const { number } = e.columns
    const value = `f.${quoteIdent(number)}`
    return {
      kind: "unnumbered",
      columns: [number],
      sql: (rows) =>
        findings(
          ownRows(rows, e.table, [number]),
          emptyNumberSql(e.contract.type, value, `${value}::text`)
        ),
    }
  }

  /** Рядок списку — власник, у якого хоч один рядок ТЧ дістає інший номер. */
  const renumbered = (column: string, old: string): Info => {
    const now = model.physical.tables
      .filter(isObjectTable)
      .find(isAt({ schema: t.schema, name: t.to }))!
    const parent = findStyleFreeColumn(now, tabularParentColumn())!.name
    const kept = t.kept.find((c) => c.to === parent)?.from
    const owner =
      kept === undefined ? `d.v${at(parent)}` : `t.${quoteIdent(kept)}`
    const object = model.objects.find((o) => o.id === now.origin.objectId)!
    const value = `d.v${at(column)}`
    const was = `t.${quoteIdent(old)}`
    return {
      kind: "renumbered",
      columns: [column],
      owner: `${object.kind} ${object.name}`,
      // Порожні власник і номер — рядки, чиї значення не обчислились
      sql: (_, values) =>
        `SELECT ${shown([[parent, owner]])} AS key, ${shown([[column, `pg_catalog.jsonb_agg(${was} ORDER BY ${value})`]])} AS was FROM ${withOld(values(t))} WHERE ${owner} IS NOT NULL AND ${value} IS NOT NULL GROUP BY ${owner} HAVING pg_catalog.bool_or(${value} IS DISTINCT FROM ${was})`,
    }
  }
  const line = taken.find(
    (c) => c.takers.lineNumber !== undefined && INTEGER.test(typeOf(c.name))
  )
  return [
    ...changes,
    ...(entry === undefined ? [] : [unnumbered(entry)]),
    ...(line === undefined
      ? []
      : [renumbered(line.takers.lineNumber!, line.name)]),
  ]
}

/** Рядок майбутньої таблиці `f`, що проходить `where`. */
const findings = (rows: string, where: string): string =>
  `SELECT f.simetra_key AS key, f.simetra_was AS was FROM ${rows} AS f WHERE ${where}`

const ownRows = (rows: FutureRows, at: TableAt, columns: readonly string[]) => {
  const own = rows(at, columns, true)
  // Таблиця групи є на цілі, а ключ до неї веде лише з наявної
  if (own === undefined)
    throw new Error(`group rows: no live rows of ${at.schema}.${at.name}`)
  return own
}

/** Втрата, «не вміщається» і з'єднання без рядка: самі обчислені значення. */
function valueChecks(t: GroupTable): Check[] {
  const key = shown(t.key.map((c, i) => [c, `d.k${i + 1}`]))
  const rows = (was: string, source: string, where: string) =>
    `SELECT ${key} AS key, ${was} AS was FROM ${source} AS d WHERE ${where}`
  const valued = t.computed.flatMap((c, i): Check[] => {
    // Номер рядка ТЧ рахує платформа: втратити чи не вмістити йому нічого
    if (c.overRows === true) return []
    const was = `d.r${i + 1}`
    const value = `d.v${i + 1}`
    const at = `d.u OPERATOR(pg_catalog.->) ${sqlLiteral(c.column)}`
    return [
      ...(c.own === undefined
        ? []
        : [
            {
              kind: "loss" as const,
              columns: [c.column],
              data: "compute" as const,
              sql: (_: FutureRows, values: (t: GroupTable) => string) =>
                rows(
                  shown([[c.column, was]]),
                  values(t),
                  `${changed(c.own!, c.type, value, was)} AND ${isFit([c.column])}`
                ),
            },
          ]),
      {
        kind: "unfit",
        columns: [c.column],
        data: "compute",
        sql: (_, values) =>
          rows(
            shown([[c.column, `${at} OPERATOR(pg_catalog.->) 'was'`]]),
            values(t),
            `(${at}) IS NOT NULL`
          ),
      },
    ]
  })
  return [
    ...valued,
    ...t.joins.flatMap((j, i): Check[] =>
      j.readers.length === 0
        ? []
        : [
            {
              kind: "missingJoin",
              columns: j.readers,
              rule: j.alias,
              data: "compute",
              sql: (_, values) =>
                rows(`d.j${i + 1}`, values(t), `d.j${i + 1} IS NOT NULL`),
            },
          ]
    ),
  ]
}

/**
 * Чи приведене значення — вже не те, що дав вираз. Порівняння не сміє впасти на
 * даних: одне обрізане значення забрало б увесь список.
 */
function changed(
  { type: own, compare }: OwnType,
  type: string,
  value: string,
  was: string
): string {
  if (compare === "value") return `${value}::${own} IS DISTINCT FROM ${was}`
  const array = type.endsWith("[]")
  const as = (base: string, x: string) =>
    `${x}::pg_catalog.${base}${array ? "[]" : ""}`
  const text = as("text", was)
  if (compare === "text") return `${as("text", value)} IS DISTINCT FROM ${text}`
  const differs = `${as("numeric", value)} IS DISTINCT FROM ${as("numeric", text)}`
  if (compare === "number") return differs
  // `007` майже завжди код, а число губить його нулі назавжди
  const zero = (x: string) => `${x} ~ '^[[:space:]]*[+-]?0[0-9]'`
  return `(${differs} OR ${array ? `EXISTS (SELECT 1 FROM pg_catalog.unnest(${text}) AS x(e) WHERE ${zero("x.e")})` : zero(text)})`
}

/**
 * Колонка, яку двигун додасть порожньою: `NULL` ні на що не посилається й ні з
 * чим не збігається, тож перевірка завжди була б порожня.
 */
const isVacant = (
  t: GroupTable,
  desired: CatalogTable,
  name: string
): boolean => {
  const column = desired.columns.find((c) => c.name === name)
  return (
    !t.kept.some((c) => c.to === name) &&
    !t.computed.some((c) => c.column === name) &&
    t.ownerScope?.column !== name &&
    column?.default === undefined &&
    column?.identity === undefined &&
    column?.generated === undefined
  )
}

/** `NULL` в обов'язковій колонці. */
function emptyChecks(
  t: GroupTable,
  desired: CatalogTable,
  live: Pick<CatalogModel, "tables">
): Check[] {
  const was = live.tables.find(isAt({ schema: t.schema, name: t.from }))
  const held = (name: string): boolean => {
    const from = t.kept.find((k) => k.to === name)?.from
    if (from !== undefined)
      return (
        t.key.includes(from) ||
        was?.columns.find((c) => c.name === from)?.notNull === true
      )
    const computed = t.computed.find((c) => c.column === name)
    if (computed !== undefined) return computed.overRows === true
    const column = desired.columns.find((c) => c.name === name)
    return (
      t.ownerScope?.column !== name &&
      (column?.default !== undefined || column?.identity !== undefined)
    )
  }
  return desired.columns
    .filter((c) => c.notNull && !held(c.name))
    .map((c) => ({
      kind: "empty",
      columns: [c.name],
      data: "compute",
      sql: (rows) =>
        findings(
          ownRows(rows, desired, [c.name]),
          `f.${quoteIdent(c.name)} IS NULL`
        ),
    }))
}

/** Однакові значення під новою унікальністю: обмеженням чи індексом. */
function uniqueChecks(
  t: GroupTable,
  desired: CatalogTable,
  parse: SqlParser
): Check[] {
  const { primaryKey } = desired
  const stays = t.primaryKey.to !== null
  const keys = [
    ...(primaryKey === undefined || stays
      ? []
      : [{ ...primaryKey, nullsNotDistinct: false }]),
    ...desired.uniques,
  ].map((k) => ({
    name: k.name,
    keys: k.columns.map(quoteIdent),
    plain: k.columns,
    reads: k.columns,
    where: undefined as string | undefined,
    nullsNotDistinct: k.nullsNotDistinct,
    // Вираз індексу, як і `CHECK`, називає функції без схеми
    data: "compute" as RowCheck["data"],
  }))
  const indexes = desired.indexes
    .filter((i) => i.unique)
    .map((i) => {
      const expressions = [
        ...i.keys.flatMap((k) => ("column" in k ? [] : [k.expression])),
        ...(i.where === undefined ? [] : [i.where]),
      ]
      const read = expressions.flatMap((e) => readsOf(e, desired, parse))
      const plain = i.keys.flatMap((k) => ("column" in k ? [k.column] : []))
      return {
        name: i.name,
        plain,
        keys: i.keys.map(
          (k) =>
            `${"column" in k ? quoteIdent(k.column) : `(${k.expression})`}${k.collation === undefined ? "" : ` COLLATE ${qualified(k.collation.schema ?? "pg_catalog", k.collation.name)}`}`
        ),
        reads: [...new Set([...plain, ...read])],
        where: i.where,
        nullsNotDistinct: i.nullsNotDistinct,
        data: (expressions.length === 0
          ? "compute"
          : "write") as RowCheck["data"],
      }
    })
  return [...keys, ...indexes]
    .filter(
      (k) =>
        // Ключ, що лишається, вже тримає кожну ширшу унікальність
        !(
          stays &&
          primaryKey?.columns.every((c) => k.plain.includes(c)) === true
        ) &&
        (k.nullsNotDistinct || !k.plain.some((c) => isVacant(t, desired, c)))
    )
    .map((k): Check => ({
      kind: "duplicate",
      columns: k.reads,
      rule: k.name,
      data: k.data,
      sql: (rows) => {
        const where = [
          ...(k.nullsNotDistinct ? [] : k.keys.map((e) => `${e} IS NOT NULL`)),
          ...(k.where === undefined ? [] : [`(${k.where})`]),
        ]
        return `SELECT s.simetra_key AS key, s.simetra_was AS was FROM (SELECT f.simetra_key, f.simetra_was, pg_catalog.count(*) OVER (PARTITION BY ${k.keys.join(", ")}) AS same FROM ${ownRows(rows, desired, k.reads)} AS f${where.length === 0 ? "" : ` WHERE ${where.join(" AND ")}`}) AS s WHERE s.same > 1`
      },
    }))
}

/**
 * Номери: збіг — тією самою вибіркою, що будує реєстр, разом із рядками реєстру
 * об'єктів поза групою; далі — номер, після якого лічильник не вміститься.
 */
function numberChecks(t: GroupTable, p: GroupRowsInput): Check[] {
  const { model } = p
  const entries = numberedTables(
    model.physical,
    model.contracts.numbering,
    model.objects
  )
  const entry = entries.find((e) => e.contract.objectId === t.id)
  if (entry === undefined) return []
  const { contract, columns, table } = entry
  const inGroup = (id: string) => p.move.tables.some((x) => x.id === id)
  const shared = entries.filter(
    (e) => e.contract.numeratorId === contract.numeratorId
  )
  const registry = (e: typeof entry, rows: FutureRows): string =>
    registrySelect(
      registrySourceOf(
        e,
        model.project.timezone,
        ownRows(rows, e.table, [...new Set(Object.values(e.columns))])
      )
    )
  // Рядки реєстру, які план перебудує, вже не діють: номери таких об'єктів
  // дає їхня таблиця, як і номери групи
  const isRebuilt = (e: typeof entry): boolean =>
    inGroup(e.contract.objectId) || p.renumbered.has(e.contract.objectId)
  const rebuilt = shared.filter(
    (e) => isRebuilt(e) && onTarget(e.table, p) !== undefined
  )
  const outside =
    onTarget(NUMBERS, p) === undefined
      ? []
      : shared.filter((e) => !isRebuilt(e))
  const own = (rows: FutureRows) =>
    ownRows(rows, table, [columns.id, columns.number])
  const found = (rows: FutureRows, source: string, where: string) =>
    `SELECT f.simetra_key AS key, f.simetra_was AS was FROM ${source} AS s JOIN ${own(rows)} AS f ON ${equal(`f.${quoteIdent(columns.id)}`, "s.row_id")} WHERE ${where}`
  const checks: Check[] = []
  if (contract.unique)
    checks.push({
      kind: "duplicate",
      columns: [columns.number],
      rule: contract.uniqueName,
      data: "compute",
      sql: (rows) => {
        const all = [
          ...rebuilt.map((e) => registry(e, rows)),
          ...(outside.length === 0
            ? []
            : [
                `SELECT ${REGISTRY_LIST} FROM ${NUMBERS_TABLE} WHERE object IN (${outside.map((e) => sqlLiteral(e.contract.objectId)).join(", ")})`,
              ]),
        ]
        return found(
          rows,
          `(SELECT n.object, n.row_id, pg_catalog.count(*) OVER (PARTITION BY n.numerator, n.scope, n.period, n.number) AS same FROM (${all.join(" UNION ALL ")}) AS n(${REGISTRY_LIST}) WHERE n.uniq)`,
          `s.object = ${sqlLiteral(contract.objectId)} AND s.same > 1`
        )
      },
    })
  if (contract.autonumber)
    checks.push({
      kind: "violation",
      columns: [columns.number],
      length: contract.length,
      data: "compute",
      sql: (rows) =>
        found(
          rows,
          `(SELECT n.* FROM (${registry(entry, rows)}) AS n(${REGISTRY_LIST}))`,
          numberExhausts("s.number", contract.type, contract.length)
        ),
    })
  return checks
}

/** Правила групи довідника, які тримає тригер: наявних рядків він не судить. */
const structureChecks = (
  t: GroupTable,
  desired: CatalogTable,
  p: GroupRowsInput
): Check[] =>
  p.model.folders
    .flatMap((f) =>
      folderStructure(f, (at, column) =>
        expectTable(p.desired.tables, at).columns.some((c) => c.name === column)
      )
    )
    .filter(
      ({ check }) =>
        isAt(desired)(check.table) &&
        !isVacant(t, desired, check.column) &&
        onTarget(check.owner.table, p) !== undefined
    )
    .map(({ check, guard }) => ({
      kind: "violation",
      columns: [check.column],
      rule: guard.insert,
      data: "compute",
      sql: (rows) => {
        const { table, key, folder } = check.owner
        return `SELECT t.simetra_key AS key, t.simetra_was AS was ${folderStructureFrom(
          check,
          {
            own: ownRows(rows, desired, [check.column]),
            owner: ownRows(rows, table, [
              key,
              ...(folder === undefined ? [] : [folder]),
            ]),
          }
        )}`
      },
    }))

type ForeignKey = CatalogTable["foreignKeys"][number]

/** Значення ключа без рядка в цілі; порожня частина ключа посилання знімає. */
const referenceCheck = (table: CatalogTable, k: ForeignKey): Check => ({
  kind: "missingReference",
  columns: k.columns,
  rule: k.name,
  data: "compute",
  sql: (rows) => {
    const { references } = k
    const target = rows(
      { schema: references.schema, name: references.table },
      references.columns
    )
    const match = k.columns.map((c, i) =>
      equal(`r.${quoteIdent(references.columns[i]!)}`, `f.${quoteIdent(c)}`)
    )
    return findings(
      ownRows(rows, table, k.columns),
      `${present(k.columns)}${target === undefined ? "" : ` AND NOT EXISTS (SELECT 1 FROM ${target} AS r WHERE ${match.join(" AND ")})`}`
    )
  },
})

/** Ключі ззовні, які план ставить на таблицю групи заново. */
function incomingChecks(p: GroupRowsInput): { at: TableAt; check: Check }[] {
  const byNew = new Map(p.move.tables.map((t) => [tableKey(t.schema, t.to), t]))
  return p.desired.tables.flatMap((table) => {
    const found = onTarget(table, p)
    if (found === undefined || found.moved !== undefined) return []
    const { live } = found
    return table.foreignKeys.flatMap((k) => {
      const target = byNew.get(
        tableKey(k.references.schema, k.references.table)
      )
      if (target === undefined) return []
      const now = (column: string) =>
        target.kept.find((c) => c.from === column)?.to ?? ""
      // Ключ на колонки, які перейменовано на місці, база вже тримає
      const held = live.foreignKeys.some(
        (o) =>
          o.references.schema === target.schema &&
          o.references.table === target.from &&
          sameList(o.columns, k.columns) &&
          sameList(o.references.columns.map(now), k.references.columns)
      )
      return held
        ? []
        : [
            {
              at: { schema: table.schema, name: table.name },
              check: referenceCheck(table, k),
            },
          ]
    })
  })
}

/**
 * `CHECK` бажаного стану. Умови йдуть під налаштуваннями запису групи, бо саме
 * так їх судить база. Правило обов'язкового значення — той самий вид, що й
 * `NULL`: для людини реквізит порожній.
 */
function ruleCheck(
  table: CatalogTable,
  check: CatalogTable["checks"][number],
  parse: SqlParser
): Check {
  const reads = readsOf(check.expression, table, parse)
  const required = reads.filter((c) =>
    requiredCheckNames(table.name, c).includes(check.name)
  )
  return {
    kind: required.length > 0 ? "empty" : "violation",
    columns: required.length > 0 ? required : reads,
    rule: check.name,
    data: "write",
    sql: (rows) =>
      findings(ownRows(rows, table, reads), `(${check.expression}) IS FALSE`),
  }
}

/**
 * Збої бази, а не значення: їх перехоплення видало б за ваду рядка. Решту —
 * помилку даних чи самого виразу — називає список.
 */
const SYSTEM_FAILURES = "^(40|53|55|57|58|XX)"

/** Обчислення впало на рядку, а не на стані бази: те саме правило, що в SQL. */
export const isRowFailure = (error: unknown): error is ApplyDbError =>
  error instanceof ApplyDbError &&
  error.sqlstate !== undefined &&
  !new RegExp(SYSTEM_FAILURES).test(error.sqlstate)

/** Таблиця значень, обчислена по одному рядку з перехопленням. */
function byRowSql(t: GroupTable, n: number): string[] {
  const fill = `pg_temp.${fillTable(n)}`
  const own = quoteIdent(t.from)
  const onKey = (row: string) =>
    t.key
      .map((c, i) => equal(`${own}.${quoteIdent(c)}`, `${row}.k${i + 1}`))
      .join(" AND ")
  const keys = t.key.map((c, i) => `${own}.${quoteIdent(c)} AS k${i + 1}`)
  const caught = (body: string, lost: string): string =>
    `BEGIN\n${body}\nEXCEPTION WHEN OTHERS THEN\nIF SQLSTATE ~ '${SYSTEM_FAILURES}' THEN RAISE; END IF;\n${lost}\nEND;`
  // Лише потрібні з'єднання: збій чужого не сміє назвати це значення
  const one = (c: ComputedColumn, i: number): string => {
    const from = `FROM ${rowsWithJoins(
      t,
      t.joins.filter((j) => j.readers.includes(c.column))
    )} WHERE ${onKey("simetra_row")}`
    const raw = wrapped(c.expression)
    const values = [
      ...(c.own === undefined ? [] : [[raw, `simetra_row.r${i + 1}`]]),
      [castExpression(c), `simetra_row.v${i + 1}`],
    ]
    return caught(
      `SELECT ${values.map(([v]) => v).join(", ")} INTO ${values.map(([, to]) => to).join(", ")} ${from};`,
      [
        "simetra_was := NULL;",
        caught(
          `SELECT ${raw}::pg_catalog.text INTO simetra_was ${from};`,
          "NULL;"
        ),
        `simetra_row.u := coalesce(simetra_row.u, '{}') OPERATOR(pg_catalog.||) ${shown([[c.column, shown([["was", "simetra_was"]])]])};`,
      ].join("\n")
    )
  }
  const body = [
    "#variable_conflict use_column",
    "DECLARE",
    "simetra_key record;",
    `simetra_row ${fill}%ROWTYPE;`,
    "simetra_was pg_catalog.text;",
    "BEGIN",
    `FOR simetra_key IN SELECT ${keys.join(", ")} FROM ${rowsWithJoins(t, [])} LOOP`,
    "simetra_row := NULL;",
    ...t.key.map((_, i) => `simetra_row.k${i + 1} := simetra_key.k${i + 1};`),
    ...t.computed.flatMap((c, i) => (c.overRows === true ? [] : [one(c, i)])),
    // Ключ, що не обчислився, вже назвали значення, які його читають
    ...t.joins.map((j, i) =>
      caught(
        `SELECT ${missingJoin(j)} INTO simetra_row.j${i + 1} FROM ${rowsWithJoins(t, t.joins.slice(0, i + 1))} WHERE ${onKey("simetra_row")};`,
        "NULL;"
      )
    ),
    `INSERT INTO ${fill} SELECT simetra_row.*;`,
    "END LOOP;",
    // По одному рядку номер завжди був би 1; впаде власник — його вже названо
    ...t.computed.flatMap((c, i) =>
      c.overRows === true
        ? [
            caught(
              `UPDATE ${fill} AS d SET v${i + 1} = s.v FROM (SELECT ${[...keys, `${castExpression(c)} AS v`].join(", ")} FROM ${rowsWithJoins(t, t.joins)}) AS s WHERE ${t.key.map((_, k) => equal(`d.k${k + 1}`, `s.k${k + 1}`)).join(" AND ")};`,
              "NULL;"
            ),
          ]
        : []
    ),
    "END",
  ].join("\n")
  const tag = dollarTag(body)
  return [`${computeSql(t, n)} WITH NO DATA`, `DO ${tag}\n${body}\n${tag}`]
}

/** Немає приведення назад (`42846`) чи рівності типу (`42883`). */
const NO_CAST = "42846"
const NO_EQUALITY = "42883"
/** `pg_type.typcategory` рядкових типів. */
const STRING_CATEGORY = "S"

/**
 * Власні типи виразів групи з живої цілі. Рядків не читає: `pg_typeof` бере тип
 * підзапиту, який нічого не повертає.
 */
export async function withOwnTypes(
  tx: ApplyTransaction,
  move: GroupMove
): Promise<GroupMove> {
  return withLocalSettings(tx, DATA_SETTINGS, async () => {
    const tables: GroupTable[] = []
    for (const t of move.tables) {
      const computed: ComputedColumn[] = []
      for (const c of t.computed) {
        const own = c.overRows === true ? undefined : await ownType(tx, t, c)
        computed.push(own === undefined ? c : { ...c, own })
      }
      tables.push({ ...t, computed })
    }
    return { tables }
  })
}

async function ownType(
  tx: ApplyTransaction,
  t: GroupTable,
  c: ComputedColumn
): Promise<OwnType | undefined> {
  const [row] = await tx.query<{ type: string; category: string }>(
    `WITH RECURSIVE x AS (SELECT pg_catalog.pg_typeof((SELECT ${wrapped(c.expression)} FROM ${rowsWithJoins(t, t.joins)} LIMIT 0))::pg_catalog.oid AS type UNION ALL SELECT b.typbasetype FROM x JOIN pg_catalog.pg_type AS b ON b.oid = x.type AND b.typtype = 'd') SELECT pg_catalog.format_type(x.type, -1) AS type, coalesce(e.typcategory, b.typcategory)::text AS category FROM x JOIN pg_catalog.pg_type AS b ON b.oid = x.type AND b.typtype <> 'd' LEFT JOIN pg_catalog.pg_type AS e ON e.oid = b.typelem AND b.typcategory = 'A'`
  )
  if (row === undefined) throw new Error("pg_typeof returned no type")
  const { type, category } = row
  const own = type.replace(/\[\]$/, "")
  const target = c.type.replace(/\[\]$/, "")
  // Приведення до того самого типу без довжини значення не міняє, а `json` від
  // `jsonb` різниться лише записом
  if (type === c.type || (own === "json" && target === "jsonb"))
    return undefined
  if (/^(text|character varying)/.test(target)) return { type, compare: "text" }
  if (/^(smallint|integer|bigint|numeric)/.test(target)) {
    if (category === STRING_CATEGORY) return { type, compare: "digits" }
    // Найбільше `double precision`, округлене до `numeric`, назад не вміщається
    if (own === "real" || own === "double precision")
      return { type, compare: "number" }
  }
  await tx.query("SAVEPOINT simetra_own_type")
  try {
    // `GROUP BY` питає рівність і в елементів масиву, а не лише в нього самого
    await tx.query(
      `SELECT pg_catalog.count(*) FILTER (WHERE x IS DISTINCT FROM x) FROM (SELECT (NULL::${c.type})::${type} AS x) AS s GROUP BY x`
    )
  } catch (error) {
    if (
      !(error instanceof ApplyDbError) ||
      (error.sqlstate !== NO_CAST && error.sqlstate !== NO_EQUALITY)
    )
      throw error
    await tx.query("ROLLBACK TO SAVEPOINT simetra_own_type")
    return { type, compare: "text" }
  }
  await tx.query("RELEASE SAVEPOINT simetra_own_type")
  return { type, compare: "value" }
}
