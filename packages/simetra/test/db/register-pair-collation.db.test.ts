import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog } from "simetra/compiler"
import type { RuntimeCatalog } from "simetra/model"
import {
  HOLDER_RATE_TABLE,
  HOLDER_READER_ID,
  TURNOVER_TABLE,
  holderDimensionLayer,
} from "../../src/compiler/__tests__/fixtures/posting-k3"
import { prepareRead } from "../../src/server/read"
import { signUp } from "./auth"
import { asRole, claimsFor, commandSteps } from "./connection"
import { type PlanNode, planNodes } from "./explain-plan"
import { OTHER, postingSession } from "./posting.support"
import { assignmentRow, insert } from "./rights-seed"

/**
 * Мітка виміру-пари крізь віртуальну таблицю (`docs/architecture/registers.md`
 * «Віртуальні таблиці»): колонка таблиці має `COLLATE "C"`, `RETURNS TABLE`
 * його не несе. DB, бо доказ — план і порядок Postgres. Оператор читання — той,
 * який будує сервер (`prepareRead`), під роллю читача; контроль залишку —
 * згенерована функція. Обсяг: тенант `A` має тисячі ключів, тож план без
 * індексу читав би їх усі.
 */

const KEYS_PER_LABEL = 1000
const session = postingSession("pair_collation", [
  { layer: holderDimensionLayer(), sql: {} },
])
const { key } = session
let tx: pg.Client
let catalog: RuntimeCatalog
let report: string
/** Документ з двома рухами поряд із тисячами рухів `report`. */
let small: string

beforeAll(async () => {
  const opened = await session.setup(async (client, row) => {
    session.ids.reader = await signUp(client)
    await row("reader@A", "org_member", {
      org_id: key("A"),
      user_id: key("reader"),
    })
    await insert(client, "org_role_assignments", {
      org_id: key("A"),
      ...assignmentRow(key("reader@A"), { archetype: HOLDER_READER_ID }),
    })
  })
  tx = opened.tx
  catalog = buildRuntimeCatalog(opened.model)
  report = (await session.draftReport(1)).id
  small = (await session.draftReport(1)).id
  // Той самий id під двома мітками: порядок ключів вирішує саме мітка.
  const holders = `(SELECT g, l.label, ('00000000-0000-4000-9000-' || lpad(g::text, 12, '0'))::uuid AS id
     FROM generate_series(1, ${KEYS_PER_LABEL}) g, (VALUES ('orga'), ('org2'), ('org_member')) l(label)) k`
  const month = `make_timestamptz(2030, m, d, 0, 0, 0, 'UTC')`
  const line = `(row_number() OVER ())::int`
  await tx.query(
    `INSERT INTO public.task_hours (org_id, period, recorder_type, recorder_id, line_number, movement_type, holder_type, holder_id, hours)
     SELECT $1, ${month}, 'task_report', $2, ${line}, 'Receipt', k.label, k.id, 1 FROM ${holders}, generate_series(1, 5) m, (VALUES (10), (20)) days(d)`,
    [key("A"), report]
  )
  await tx.query(
    `INSERT INTO public.${TURNOVER_TABLE} (org_id, period, recorder_type, recorder_id, line_number, holder_type, holder_id, hours)
     SELECT $1, ${month}, 'task_report', $2, ${line}, k.label, k.id, 1 FROM ${holders}, generate_series(1, 5) m, (VALUES (10), (20)) days(d)`,
    [key("A"), report]
  )
  await tx.query(
    `INSERT INTO public.${HOLDER_RATE_TABLE} (org_id, period, holder_type, holder_id, rate)
     SELECT $1, ${month}, k.label, k.id, m FROM ${holders}, generate_series(1, 5) m, (VALUES (10), (20)) days(d) ORDER BY k.label COLLATE "C", k.id, m, d`,
    [key("A")]
  )
  const own = `(VALUES (10), (20)) days(d)`
  await tx.query(
    `INSERT INTO public.task_hours (org_id, period, recorder_type, recorder_id, line_number, movement_type, holder_type, holder_id, hours)
     SELECT $1, make_timestamptz(2030, 3, d, 0, 0, 0, 'UTC'), 'task_report', $2, d, 'Receipt', 'org2', $3, 1 FROM ${own}`,
    [key("A"), small, holderId(500)]
  )
  await tx.query(
    `INSERT INTO public.${TURNOVER_TABLE} (org_id, period, recorder_type, recorder_id, line_number, holder_type, holder_id, hours)
     SELECT $1, make_timestamptz(2030, 3, d, 0, 0, 0, 'UTC'), 'task_report', $2, d, 'org2', $3, 1 FROM ${own}`,
    [key("A"), small, holderId(500)]
  )
  await tx.query(
    `ANALYZE public.task_hours, public.task_hours_totals, public.task_hours_turnovers_month,
             public.${TURNOVER_TABLE}, public.${TURNOVER_TABLE}_turnovers_month, public.${HOLDER_RATE_TABLE}`
  )
}, 300_000)

afterAll(() => session.teardown(), 60_000)

const HOURS = { kind: "AccumulationRegister", name: "TaskHours" }
const TURNOVER = { kind: "AccumulationRegister", name: "TaskTurnover" }
const RATE = { kind: "InformationRegister", name: "HolderRate" }
// Рухи кожного місяця — 10 і 20 числа: у краях періоду є що читати.
const AT = "2030-04-15T00:00:00Z"
const FROM = "2030-02-15T00:00:00Z"

/**
 * Джерело, таблиці, чию пару беруть в умову індексу обидва плани, і ті, де її
 * бере лише власний: межі періоду хвоста загальний план оцінює наосліп і може
 * вибрати індекс за періодом.
 */
const SOURCES = [
  [
    "sliceLast",
    RATE,
    { virtualTable: "sliceLast", at: AT },
    [HOLDER_RATE_TABLE],
    [],
  ],
  [
    "balance",
    HOURS,
    { virtualTable: "balance", at: AT },
    ["task_hours", "task_hours_totals", "task_hours_turnovers_month"],
    [],
  ],
  [
    "balanceAndTurnovers",
    HOURS,
    { virtualTable: "balanceAndTurnovers", from: FROM, to: AT },
    ["task_hours", "task_hours_totals", "task_hours_turnovers_month"],
    [],
  ],
  [
    "turnovers",
    TURNOVER,
    { virtualTable: "turnovers", from: FROM, to: AT },
    [`${TURNOVER_TABLE}_turnovers_month`],
    [TURNOVER_TABLE],
  ],
] as const

const holderId = (n: number) =>
  `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`

function statementOf(query: object): { text: string; params: unknown[] } {
  const prepared = prepareRead(catalog, query)
  if ("error" in prepared) throw new Error(JSON.stringify(prepared.error))
  return prepared.plan.statement as { text: string; params: unknown[] }
}

/** `fn` під роллю читача; точка збереження повертає власника. */
async function asReader<T>(fn: () => Promise<T>): Promise<T> {
  await tx.query("SAVEPOINT reader")
  try {
    await asRole(tx, "user", claimsFor("user", key("reader")))
    return await fn()
  } finally {
    await tx.query("ROLLBACK TO SAVEPOINT reader")
  }
}

/**
 * Плани підготовленого оператора: `first` — власний, із значеннями параметрів
 * (так його планує сервер), `seventh` — після шести виконань, коли Postgres уже
 * сам вибирає між загальним і власним.
 */
async function plansOf(
  query: object
): Promise<Record<"first" | "seventh", PlanNode[]>> {
  const { text, params } = statementOf(query)
  const name = `pair_${randomUUID().replaceAll("-", "")}`
  const args = params
    .map((p) => (p === null ? "NULL" : tx.escapeLiteral(String(p))))
    .join(", ")
  return asReader(async () => {
    await tx.query(`PREPARE ${name} AS ${text}`)
    try {
      const explain = async () => {
        const { rows } = await tx.query<{ "QUERY PLAN": unknown }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE ${name}(${args})`
        )
        return planNodes(rows[0]!["QUERY PLAN"])
      }
      const first = await explain()
      for (let i = 0; i < 5; i++) await tx.query(`EXECUTE ${name}(${args})`)
      return { first, seventh: await explain() }
    } finally {
      await tx.query(`DEALLOCATE ${name}`)
    }
  })
}

async function rowsOf(query: object): Promise<Record<string, unknown>[]> {
  const { text, params } = statementOf(query)
  const { rows } = await asReader(() => tx.query<{ row: string }>(text, params))
  return rows.map((r) => JSON.parse(r.row) as Record<string, unknown>)
}

describe("a virtual table over a pair dimension, read by a reader", () => {
  it.each(SOURCES)(
    "%s: a condition on the pair is an index condition by the label and the id",
    async (_, register, source, always, custom) => {
      const plans = await plansOf({
        register,
        source,
        where: {
          attribute: "holder",
          op: "eq",
          value: { type: "Catalog.Org2", id: holderId(7) },
        },
        limit: 10,
      })
      for (const [mode, tables] of [
        ["first", [...always, ...custom]],
        ["seventh", always],
      ] as const) {
        const nodes = plans[mode]
        expect(nodes.filter((n) => n.type === "Function Scan")).toEqual([])
        for (const table of tables) {
          const label = `${mode}: ${table}`
          const scans = nodes.filter((n) => n.relation === table)
          expect(scans.length, label).toBeGreaterThan(0)
          for (const scan of scans) {
            const conditions = scan.arms.map((a) => a.condition).join("\n")
            expect(conditions, label).toContain("holder_type")
            expect(conditions, label).toContain("holder_id")
          }
        }
      }
    }
  )

  // Мітка реєстратора в `UNION ALL` стоїть поруч із `NULL` інших гілок.
  // Мутація: сервер не повертає колляцію мітки (`resultColumns`) — відбір читає
  // весь регістр.
  it.each([
    ["task_hours", HOURS],
    [TURNOVER_TABLE, TURNOVER],
  ])(
    "turnoversByPeriod of %s: a condition on the document reads its movements by the recorder key",
    async (table, register) => {
      const query = {
        register,
        source: {
          virtualTable: "turnoversByPeriod",
          from: null,
          to: null,
          periodicity: "recorder",
        },
        where: {
          attribute: "recorder",
          op: "eq",
          value: { type: "Document.TaskReport", id: small },
        },
        limit: 10,
      }
      expect(await rowsOf(query)).toHaveLength(2)
      for (const [mode, nodes] of Object.entries(await plansOf(query))) {
        const executed = nodes.filter(
          (n) =>
            n.relation !== undefined &&
            n.relation.startsWith(table) &&
            n.loops! > 0
        )
        expect(
          executed.map((n) => n.relation),
          mode
        ).toEqual([table])
        const conditions = executed[0]!.arms.map((a) => a.condition).join("\n")
        expect(conditions, mode).toContain("recorder_type")
        expect(conditions, mode).toContain("recorder_id")
      }
    }
  )

  it("sliceLast: the first page stops early instead of reading every record of the tenant", async () => {
    const plans = await plansOf({
      register: RATE,
      source: { virtualTable: "sliceLast", at: AT },
      limit: 10,
    })
    for (const [mode, nodes] of Object.entries(plans)) {
      const scans = nodes.filter((n) => n.relation === HOLDER_RATE_TABLE)
      expect(scans, mode).toHaveLength(1)
      expect(scans[0]!.rows, mode).toBeLessThan(200)
    }
  })

  it.each(SOURCES)(
    "%s: pages follow the label byte by byte, without a gap or a repeat between them",
    async (_, register, source) => {
      const where = {
        attribute: "holder",
        op: "in",
        value: ["Catalog.OrgMember", "Catalog.Org2", "Catalog.Orga"].flatMap(
          (type) => [1, 2].map((n) => ({ type, id: holderId(n) }))
        ),
      }
      const seen: unknown[] = []
      for (const offset of [0, 1, 2, 3, 4, 5, 6])
        for (const row of await rowsOf({
          register,
          source,
          where,
          offset,
          limit: 1,
        }))
          seen.push([row.holder_type, row.holder_id])
      expect(seen).toEqual([
        ["org2", holderId(1)],
        ["org2", holderId(2)],
        ["org_member", holderId(1)],
        ["org_member", holderId(2)],
        ["orga", holderId(1)],
        ["orga", holderId(2)],
      ])
    }
  )
})

describe("balance_check over a pair dimension", () => {
  it("the seventh call in a session narrows every branch through a key code index", async () => {
    const context = {
      action: "post" as const,
      object: "task_report",
      root: report,
    }
    const RELATIONS = [
      "task_hours",
      "task_hours_totals",
      "task_hours_turnovers_month",
    ]
    // План усередині plpgsql `EXPLAIN` не показує: судять лічильники
    // читання цієї транзакції.
    const stats = async (c: pg.Client) =>
      (
        await c.query<{
          relation: string
          seq: number
          code_scans: number
          read: number
        }>(
          `SELECT t.relname AS relation, pg_stat_get_xact_numscans(t.oid)::int AS seq,
                  sum(pg_stat_get_xact_numscans(i.indexrelid)) FILTER (WHERE ic.relname LIKE '%simetra_key_code%')::int AS code_scans,
                  (pg_stat_get_xact_tuples_returned(t.oid) + sum(pg_stat_get_xact_tuples_returned(i.indexrelid)))::int AS read
             FROM pg_class t JOIN pg_index i ON i.indrelid = t.oid JOIN pg_class ic ON ic.oid = i.indexrelid
            WHERE t.relnamespace = 'public'::regnamespace AND t.relname = ANY($1)
            GROUP BY t.oid, t.relname ORDER BY t.relname`,
          [RELATIONS]
        )
      ).rows
    const draft = await session.draftReport(1)
    await tx.query(
      "UPDATE public.task_report_lines SET spent = 4 WHERE parent_id = $1",
      [draft.id]
    )
    const own = { ...context, root: draft.id }
    const read = {
      context: own,
      sql: `SELECT hours::text AS hours FROM public.task_report_task_hours_balance_check($1::uuid, 'date', $2::timestamptz)`,
      params: [draft.id, OTHER],
    }
    const { completed, refusal } = await commandSteps(
      tx,
      claimsFor("user", key("c")),
      [
        {
          context: own,
          sql: `SELECT public.task_report_post_movements($1::uuid)`,
          params: [draft.id],
        },
        ...Array.from({ length: 6 }, () => read),
        { check: stats },
        read,
        { check: stats },
      ]
    )
    expect(refusal).toBeUndefined()
    expect((completed[8] as pg.QueryResult).rows).toEqual([{ hours: "4.00" }])
    const before = completed[7] as Awaited<ReturnType<typeof stats>>
    const after = completed[9] as Awaited<ReturnType<typeof stats>>
    expect(after.map((r) => r.relation)).toEqual(RELATIONS)
    for (const [i, row] of after.entries()) {
      const was = before[i]!
      expect(row.seq - was.seq, `${row.relation}: seq scans`).toBe(0)
      expect(
        row.code_scans - was.code_scans,
        `${row.relation}: key code index`
      ).toBeGreaterThan(0)
      expect(row.read - was.read, `${row.relation}: entries read`).toBeLessThan(
        20
      )
    }
  })
})
