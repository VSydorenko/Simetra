import { beforeAll, describe, expect, it } from "vitest"
import {
  canonicalSnapshot,
  type CompiledModel,
  type QualifiedName,
} from "simetra/compiler"
import { quoteIdent } from "simetra/model"
import { APPLY_READERS } from "../../../compiler/rights/reader-table"
import {
  readerProblems,
  statementReads,
  type RightsReader,
} from "../../../compiler/rights/readers"
import { loadSqlParser, type SqlParser } from "../../../compiler/sql/parse"
import {
  loadPlpgsqlParser,
  type PlpgsqlParser,
} from "../../../compiler/sql/plpgsql"
import {
  RIGHTS_READER_FIXTURES,
  compileRights,
} from "../../../compiler/__tests__/fixtures/rights"
import { uuid } from "../../../compiler/__tests__/helpers"
import type { PreservedTable } from "../artifact"
import type { ApplyDatabase, ApplyTransaction } from "../port"
import {
  castProbeQuery,
  dataComputeSql,
  dataGuardSql,
  preservationQuery,
} from "../promotion"
import {
  runRightsMaintenance,
  type RightsMaintenanceRequest,
} from "../rights-maintenance"
import {
  objectRefs,
  readRightsSourceFacts,
  rightsSourceInput,
  type RightsSourceInput,
} from "../rights-sources"

/*
 * Страж читачів прав T2 (перелік читачів,
 * `docs/architecture/rights-administration.md` «Аналіз прав»): кожен запит,
 * який видають три точки входу застосування над об'єднанням фікстур і який
 * читає таблиці прав, має рядок переліку (`statementReads`).
 * Ключ читача — точка входу + фаза чи дія + мітка будівника (перша колонка
 * виводу), з порядковим номером лише всередині прогону фази (`observeRun`);
 * межа: нова гілка, якої жоден сценарій не проходить, стражу не видна.
 */

let parse: SqlParser
let plpgsql: PlpgsqlParser
const readers: RightsReader[] = []

/** Записувальний фейк `tx`: кожен виданий оператор іде в `sent`. */
function recordingTx(
  answer: (sql: string, params: readonly unknown[]) => unknown[]
): { tx: ApplyTransaction; sent: string[] } {
  const sent: string[] = []
  const tx: ApplyTransaction = {
    async query<R extends Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = []
    ): Promise<R[]> {
      sent.push(sql)
      return answer(sql, params) as R[]
    },
    extract() {
      throw new Error("the rights readers never extract")
    },
  }
  return { tx, sent }
}

/**
 * Мітка будівника — ім'я першої колонки виводу оператора: псевдонім чи
 * колонка без псевдоніма.
 */
function label(sql: string): string {
  const parsed = parse(sql)
  const stmt = parsed.ok ? parsed.statements[0]?.stmt : undefined
  const target = (
    stmt as
      | {
          SelectStmt?: {
            targetList?: {
              ResTarget?: {
                name?: string
                val?: {
                  ColumnRef?: { fields?: { String?: { sval?: string } }[] }
                }
              }
            }[]
          }
        }
      | undefined
  )?.SelectStmt?.targetList?.[0]?.ResTarget
  return (
    target?.name ??
    target?.val?.ColumnRef?.fields?.at(-1)?.String?.sval ??
    "statement"
  )
}

/** Читання `rightsSourceInput`/`readRightsSourceFacts`: кожна таблиця доступна й має колонки. */
const sourceAnswers = (sql: string, params: readonly unknown[]): unknown[] => {
  const column = (i: number) => params[i] as string[]
  if (sql.includes(" AS source_owned"))
    return column(0).map((schema, i) => ({
      table_schema: schema,
      table_name: column(1)[i],
      source_owned: true,
    }))
  if (sql.includes(" AS source_column"))
    return column(0).map((schema, i) => ({
      table_schema: schema,
      table_name: column(1)[i],
      source_column: column(2)[i],
    }))
  if (sql.includes("pg_catalog.current_setting(s.name)"))
    return column(0).map(() => ({ value: "on" }))
  if (sql.includes(" AS present")) return [{ present: true }]
  return []
}

async function rightsSourcesScenario(
  model: CompiledModel,
  observe: Observe
): Promise<void> {
  const input = rightsSourceInput(
    model.contracts,
    model.physical,
    model.project.naming.attributeCase,
    objectRefs(model.objects),
    canonicalSnapshot(model)
  )
  // `rightsSourceInput` нічого не виконує: судиться повернений SQL.
  for (const catalog of input.catalogs)
    observe(
      `rightsSources:input:holders.${catalog.level.level}`,
      catalog.holdersSql
    )
  // Фаза — джерела без довідників і по довіднику кожного рівня: мітка
  // будівника тоді не залежить від порядку довідників фікстури.
  const phases: [string, RightsSourceInput][] = [
    ["sources", { ...input, catalogs: [] }],
    ...input.catalogs.map((catalog): [string, RightsSourceInput] => [
      `catalog.${catalog.level.level}`,
      { ...input, assignments: [], catalogs: [catalog] },
    ]),
  ]
  for (const [phase, phaseInput] of phases) {
    const { tx, sent } = recordingTx(sourceAnswers)
    await readRightsSourceFacts(tx, phaseInput)
    observeRun(`rightsSources:${phase}`, sent, observe)
  }
}

const USER = uuid(9801)
const SCOPE = uuid(9802)
const MEMBER = uuid(9803)

const MAINTENANCE: RightsMaintenanceRequest[] = [
  { action: "firstGlobalAssignment", user: USER, role: "GlobalAdmin" },
  { action: "restoreGlobalFullAccess", user: USER },
  {
    action: "tenantFullAccess",
    scopeKind: "org",
    scope: SCOPE,
    user: USER,
    role: "OrgAdmin",
  },
  {
    action: "member",
    scopeKind: "org",
    scope: SCOPE,
    user: USER,
    roles: ["OrgAdmin"],
  },
]

/**
 * Дія обслуговування з фейком, що проводить її до кінця: учасника немає
 * (`member: null`) чи він є, носія немає, записане дієве.
 */
async function maintenanceScenario(
  model: CompiledModel,
  request: RightsMaintenanceRequest,
  member: string | null,
  observe: Observe
): Promise<void> {
  const { tx, sent } = recordingTx((sql) => {
    const has = (alias: string) => sql.includes(` AS ${alias}`)
    if (has("development")) return [{ development: true }]
    if (has("locked")) return [{ locked: true }]
    if (has("hash")) return [{ hash: model.hash }]
    if (has("invalid")) return [{ invalid: false, service: false }]
    if (has("root") || has("effective")) return [{ x: 1 }]
    if (has("member")) return member === null ? [] : [{ member }]
    if (has("violation")) return [{ violation: null }]
    if (has("id")) return [{ id: uuid(9810 + sent.length) }]
    return []
  })
  const dbs: ApplyDatabase = {
    statement: () => Promise.reject(new Error("no statement expected")),
    transaction: async (_db, _end, fn) => fn(tx),
  }
  await runRightsMaintenance(dbs, { url: "postgres://t2/db" }, model, request)
  observeRun(`maintenance:${request.action}`, sent, observe)
}

/** Таблиці прав моделі з видом: довідники членства, призначень і джерела. */
function rightsTables(model: CompiledModel): [string, QualifiedName][] {
  const c = model.contracts
  const named = (
    kind: string,
    table: QualifiedName
  ): [string, QualifiedName] => [kind, table]
  return [
    ...c.membership.map((m) => named("membershipCatalog", m.table)),
    ...c.rightsCatalogs.map((r) =>
      named(`${r.level.level}Assignments`, r.assignments.table)
    ),
    ...c.membershipSources.map((s) => named("membershipSource", s.table)),
    ...c.assignmentSources.map((s) => named("assignmentSource", s.table)),
  ]
}

/**
 * Будівники даних промоції над синтетичною таблицею кожної таблиці прав
 * (будівники — чисті генератори SQL; справжній перехід дає задача #722).
 * Ключ — будівник + вид таблиці прав.
 */
function promotionScenario(model: CompiledModel, observe: Observe): void {
  for (const [kind, table] of rightsTables(model)) {
    const physical = model.physical.tables.find(
      (t) => t.schema === table.schema && t.name === table.name
    )!
    const key = physical.primaryKey!.columns[0]!
    const at = { schema: table.schema, table: table.name }
    const preserved: PreservedTable = {
      before: at,
      after: at,
      key: { before: quoteIdent(key), after: quoteIdent(key) },
      columns: [{ before: quoteIdent(key), after: quoteIdent(key) }],
    }
    const column = {
      step: "d1",
      column: key,
      type: "uuid",
      expression: quoteIdent(key),
      kind: "backfill" as const,
      guard: "",
    }
    const builders: [string, string][] = [
      ["preservation.before", preservationQuery(preserved, "before")],
      ["preservation.after", preservationQuery(preserved, "after")],
      ["castProbe", castProbeQuery(preserved, preserved.columns[0]!)],
      ["dataGuard", dataGuardSql(at, column, "compare")],
      [
        "dataCompute",
        dataComputeSql({
          temp: "simetra_fill_1",
          before: { ...at, key },
          after: { ...at, key },
          columns: [column],
        }),
      ],
    ]
    for (const [builder, sql] of builders)
      observe(`promotion:${builder}:<${kind}>`, sql)
  }
}

/** Запис оператора під ключем `reader`; `true` — оператор читає таблиці прав. */
type Observe = (reader: string, sql: string) => boolean

/**
 * Оператори одного прогону фази чи дії: n-й читач таблиць прав з тією самою
 * міткою (n ≥ 2) отримує суфікс `#n`, тож новий запит з міткою з таблиці
 * не ховається за наявним.
 */
function observeRun(
  prefix: string,
  sent: readonly string[],
  observe: Observe
): void {
  const count = new Map<string, number>()
  for (const sql of sent) {
    const base = `${prefix}:${label(sql)}`
    const n = (count.get(base) ?? 0) + 1
    if (observe(n === 1 ? base : `${base}#${n}`, sql)) count.set(base, n)
  }
}

/** Збирач читачів у `into`. */
function observer(model: CompiledModel, into: RightsReader[]): Observe {
  const reads = statementReads(model, parse, plpgsql)
  return (reader, sql) => {
    const relations = reads(sql)
    if (relations === undefined) return false
    into.push({ reader, identity: `statement:${reader}`, relations })
    return true
  }
}

/** Модель фікстури `policy` — для випадку порядкового номера. */
let policy: CompiledModel

beforeAll(async () => {
  ;[parse, plpgsql] = await Promise.all([loadSqlParser(), loadPlpgsqlParser()])
  for (const [name, build] of RIGHTS_READER_FIXTURES) {
    const result = await compileRights(build())
    expect(result.model, name).toBeDefined()
    const model = result.model!
    const observe = observer(model, readers)
    if (name === "policy") policy = model
    await rightsSourcesScenario(model, observe)
    for (const request of MAINTENANCE)
      for (const member of [null, MEMBER])
        await maintenanceScenario(model, request, member, observe)
    promotionScenario(model, observe)
  }
}, 300_000)

describe("rights readers of the apply tier", () => {
  it("lists every query the three entry points issue", () => {
    expect(readerProblems(readers, APPLY_READERS)).toEqual([])
  })

  // Кожна точка входу й кожна дія обслуговування видала запит до таблиць
  // прав: інакше страж мовчки не бачив би її читачів.
  it.each([
    "rightsSources:input:",
    "rightsSources:sources:",
    "rightsSources:catalog.global:",
    "rightsSources:catalog.scope:",
    ...MAINTENANCE.map((r) => `maintenance:${r.action}:`),
    "promotion:",
  ])("observes readers of %s", (prefix) => {
    expect(readers.some((r) => r.reader.startsWith(prefix))).toBe(true)
  })

  // Новий запит фази з міткою наявного читача — окремий читач без рядка.
  it("keys a second query with a listed label by its ordinal in the phase", async () => {
    const model = policy
    const input = rightsSourceInput(
      model.contracts,
      model.physical,
      model.project.naming.attributeCase,
      objectRefs(model.objects),
      canonicalSnapshot(model)
    )
    const catalog = input.catalogs.find((c) => c.level.level === "scope")!
    const { tx, sent } = recordingTx(sourceAnswers)
    await readRightsSourceFacts(tx, {
      ...input,
      assignments: [],
      catalogs: [catalog],
    })
    const table = `${quoteIdent(catalog.assignments.schema)}.${quoteIdent(catalog.assignments.name)}`
    const seen: RightsReader[] = []
    observeRun(
      "rightsSources:catalog.scope",
      [...sent, `SELECT a.id, a.scope FROM ${table} a`],
      observer(model, seen)
    )
    expect(
      readerProblems(seen, APPLY_READERS).filter((p) =>
        p.startsWith("unlisted")
      )
    ).toEqual([
      expect.stringContaining(
        "unlisted reader rightsSources:catalog.scope:id#2"
      ),
    ])
  })
})
