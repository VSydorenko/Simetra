import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import type pg from "pg"
import type { CompiledModel, RegisterContract } from "simetra/compiler"
import { PLATFORM_ROLES, PROVIDER_API_ROLES, quoteIdent } from "simetra/model"
import { attribute, uuid } from "../../src/compiler/__tests__/helpers"
import { registersK4 } from "../../src/compiler/__tests__/fixtures/registers-k4"
import {
  HOURS_TABLES,
  ORG_MEMBER_ROLE_ID,
  ROLE_FILE,
  TASK_HOURS_FILE,
  type Layer,
  compileRights,
  grant,
  objects,
  policyDomain,
  refAttribute,
  role,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import {
  asRole,
  claimsFor,
  queryAs,
  testRoleName,
  withRollback,
} from "./connection"
import { type PlanNode, planNodes } from "./explain-plan"
import {
  type Row,
  deploy,
  insert,
  organization,
} from "./register-totals.support"
import {
  PERIODICITIES,
  type Call,
  type Form,
  type Movement,
  type Shape,
  balanceAndTurnoversCall,
  balanceAndTurnoversOracle,
  balanceCall,
  balanceOracle,
  movement,
  STOCK_K5A,
  ms,
  recorderId,
  registersK5a,
  sorted,
  turnoversByPeriodCall,
  turnoversByPeriodOracle,
  write,
} from "./register-virtual-tables.support"
import {
  assignmentRow,
  deploy as deployRights,
  insert as seedRow,
  orgDeltaRow,
  profileLayer,
} from "./rights-seed"

/**
 * Безпека, інлайнинг і інтерфейс віртуальних таблиць регістрів
 * накопичення (`docs/architecture/registers.md` «Віртуальні таблиці»):
 * DB, бо доказ — що Postgres сам робить з функцією: чи інлайнить її, під чиїм
 * RLS читає три таблиці, за яким шляхом розв'язує імена тіла й які індекси
 * бере в загальному плані. Оракул — пряма сума рухів
 * (`register-virtual-tables.support.ts`). Зріз останніх регістра відомостей —
 * лише його план; рядки зрізу перевіряє
 * `packages/designer/src/__tests__/register-records.db.test.ts`.
 */

const HOURS: Shape = {
  table: HOURS_TABLES.movements,
  key: ["org_id", "region_id"],
  resources: [{ name: "hours", scale: 2 }],
  balance: true,
}

/** Функція і її двійник: ті самі рядки, права й план вбудовування. */
const FORMS: readonly Form[] = ["function", "rows"]

/** Домен політик (`TaskHours` з виміром доступу `region`) під профілем прогону. */
async function rightsModel(layer: Layer = {}): Promise<CompiledModel> {
  const result = await compileRights(policyDomain(profileLayer(), layer))
  expect(result.diagnostics).toEqual([])
  return result.model!
}

/** Читачі `TaskHours` організації: `full` — усе, `narrow` — лише регіон `r1`. */
interface Readers {
  org: string
  r1: string
  r2: string
  full: string
  narrow: string
}

/**
 * Читачі регістра `TaskHours` в організації `org`: `full` — `OrgMember`
 * (читає все), `narrow` — кастомна роль на `OrgMember` з `deny read@any` на
 * годинах і регіоном `r1` у `MemberRegion`: лишається лише вимір.
 */
async function seedReaders(
  client: pg.Client,
  org: string,
  regions: [string, string]
): Promise<Readers> {
  const [r1, r2] = regions
  const full = await signUp(client)
  const narrow = await signUp(client)
  const member = async (user: string) => {
    const id = randomUUID()
    await seedRow(client, "org_member", { id, org_id: org, user_id: user })
    return id
  }
  const fullMember = await member(full)
  const narrowMember = await member(narrow)
  const denyRead = randomUUID()
  await seedRow(client, "org_roles", {
    id: denyRead,
    org_id: org,
    archetype: ORG_MEMBER_ROLE_ID,
  })
  await seedRow(
    client,
    "org_roles_delta",
    orgDeltaRow(org, denyRead, 1, [
      "deny",
      HOURS_TABLES.movements,
      "read",
      "any",
    ])
  )
  await seedRow(client, "org_role_assignments", {
    org_id: org,
    ...assignmentRow(fullMember, { archetype: ORG_MEMBER_ROLE_ID }),
  })
  await seedRow(client, "org_role_assignments", {
    org_id: org,
    ...assignmentRow(narrowMember, { customRole: denyRead }),
  })
  await seedRow(client, "member_region", {
    org_id: org,
    member_id: narrowMember,
    region_id: r1,
  })
  return { org, r1, r2, full, narrow }
}

async function region(client: pg.Client, org: string): Promise<string> {
  const id = randomUUID()
  await seedRow(client, "region", { id, org_id: org })
  return id
}

/** Рядки виклику від ролі запиту з `sub` користувача. */
async function readAs(
  client: pg.Client,
  user: string,
  { sql, params }: Call
): Promise<Row[]> {
  const result = await queryAs<Row>(
    client,
    "user",
    claimsFor("user", user),
    sql,
    params
  )
  if (!("rows" in result)) throw new Error(`read as user: ${result.code}`)
  return sorted(result.rows)
}

describe("register virtual tables: SECURITY INVOKER under the caller's RLS", () => {
  // Мутації: функція `SECURITY DEFINER`; політика `turnovers_month` без виміру доступу.
  it("a reader of one dimension value sees only its keys in every branch, with the sums of its movements", async () => {
    await withRollback(async (client) => {
      await deployRights(client, await rightsModel())
      const org = randomUUID()
      const other = randomUUID()
      await seedRow(client, "organization", { id: org })
      await seedRow(client, "organization", { id: other })
      const regions: [string, string] = [
        await region(client, org),
        await region(client, org),
      ]
      const foreign = await region(client, other)
      const readers = await seedReaders(client, org, regions)

      const at = ms("2026-02-10T12:00:00Z")
      const to = ms("2026-04-05T00:00:00Z")
      const doc = recorderId(5)
      // Кожен ключ має рядок `totals`, обороти місяців після моменту, рухи
      // місяця моменту після межі й рухи країв періоду: ключ, видимий хоч в
      // одній гілці, дав би фантомний рядок.
      const movements = (
        [
          [org, regions[0], 1],
          [org, regions[1], 100],
          [other, foreign, 10_000],
        ] as const
      ).flatMap(([orgId, regionId, scale]) => {
        const m = (
          period: string | number,
          units: number,
          overrides: Partial<Movement> = {}
        ) =>
          movement(
            { org_id: orgId, region_id: regionId },
            period,
            [units * scale * 100],
            { type: "task_report", id: recorderId(3), ...overrides }
          )
        return [
          m("2026-01-10T10:00:00Z", 64),
          m(at - 1000, 32),
          m(at, 1, { id: recorderId(1) }),
          m(at, 2, { id: doc }),
          m(at, 4, { id: recorderId(9) }),
          m("2026-02-20T10:00:00Z", 8, { receipt: false }),
          m("2026-03-10T10:00:00Z", 16),
          m("2026-04-03T10:00:00Z", 2, { receipt: false }),
        ]
      })
      await write(client, HOURS, movements)
      const of = (pick: (m: Movement) => boolean) => movements.filter(pick)
      const narrowRows = of((m) => m.key.region_id === readers.r1)
      const fullRows = of((m) => m.key.org_id === readers.org)

      const calls: [string, Call, (rows: Movement[]) => Row[]][] = [
        [
          "balance(NULL)",
          balanceCall(HOURS, null),
          (rows) => balanceOracle(HOURS, rows, null),
        ],
        ...[false, true].flatMap((inclusive) =>
          FORMS.map((form): [string, Call, (rows: Movement[]) => Row[]] => {
            const recorder = { type: "task_report", id: doc, inclusive }
            return [
              `balance ${form} (at, doc, inclusive ${inclusive})`,
              balanceCall(HOURS, at, recorder, form),
              (rows) => balanceOracle(HOURS, rows, at, recorder),
            ]
          })
        ),
        [
          "balance_and_turnovers(at, April)",
          balanceAndTurnoversCall(HOURS, at, to),
          (rows) => balanceAndTurnoversOracle(HOURS, rows, at, to),
        ],
      ]
      for (const [label, call, oracle] of calls) {
        const narrow = await readAs(client, readers.narrow, call)
        expect(narrow, `narrow ${label}`).toEqual(sorted(oracle(narrowRows)))
        expect(narrow.length, `narrow ${label}`).toBe(1)
        // Повний читач бачить обидва регіони організації: дані є, ховає їх
        // лише RLS вузького читача.
        expect(
          await readAs(client, readers.full, call),
          `full ${label}`
        ).toEqual(sorted(oracle(fullRows)))
      }
      // Рядків на ключ тут кілька: ті самі ключі, що в решти таблиць, — у кожній
      // періодичності, бо кожна читає свої гілки.
      for (const [periodicity, form] of PERIODICITIES.flatMap((p) =>
        FORMS.map((form) => [p, form] as const)
      )) {
        const label = `turnovers_by_period ${form} (at, April, ${periodicity})`
        const call = turnoversByPeriodCall(HOURS, at, to, periodicity, form)
        const oracle = (rows: Movement[]) =>
          sorted(turnoversByPeriodOracle(HOURS, rows, at, to, periodicity))
        const narrow = await readAs(client, readers.narrow, call)
        expect(narrow, `narrow ${label}`).toEqual(oracle(narrowRows))
        expect(new Set(narrow.map((r) => r.region_id)), label).toEqual(
          new Set([readers.r1])
        )
        expect(
          await readAs(client, readers.full, call),
          `full ${label}`
        ).toEqual(oracle(fullRows))
      }
    })
  })

  // Реквізит `zone` — на той самий довідник, що й вимір доступу `region`, але
  // поза ключем підсумків: якби рядки одного ключа ховалися за ним, рухи
  // розійшлися б з підсумками. Компілятор носія-реквізиту не приймає
  // (`rights.register-access-dimension`).
  // Мутація: носій політики рухів — `zone_id` замість виміру.
  it("an attribute outside the key does not split a key: a reader sees all movements of its key, and they add up to its totals", async () => {
    await withRollback(async (client) => {
      await deployRights(
        client,
        await rightsModel({
          [TASK_HOURS_FILE]: {
            attributes: [
              attribute("zone", {
                physicalName: "zone_id",
                type: "Ref",
                ref: { kind: "Catalog", name: "Region" },
              }),
            ],
          },
        })
      )
      const org = randomUUID()
      await seedRow(client, "organization", { id: org })
      const regions: [string, string] = [
        await region(client, org),
        await region(client, org),
      ]
      const { r1, r2, narrow, full } = await seedReaders(client, org, regions)
      const rows = [
        { region_id: r1, zone_id: r1, hours: 1 },
        { region_id: r1, zone_id: r2, hours: 2 },
        { region_id: r1, zone_id: null, hours: 4 },
        { region_id: r2, zone_id: r1, hours: 8 },
        { region_id: r2, zone_id: r2, hours: 16 },
      ]
      await insert(
        client,
        HOURS_TABLES.movements,
        rows.map((row, i) => ({
          ...row,
          org_id: org,
          period: "2026-01-10T10:00:00Z",
          recorder_type: "task_report",
          recorder_id: recorderId(1),
          line_number: i + 1,
          active: true,
          movement_type: "Receipt",
        }))
      )
      const hours = async (user: string, from: string) =>
        (
          await readAs(client, user, {
            sql: `SELECT region_id::text AS region, hours::text AS hours FROM ${from}`,
            params: [],
          })
        )
          .map((r) => [r.region, Number(r.hours)] as const)
          .sort(([, a], [, b]) => a - b)
      const { movements, totals, turnoversMonth } = HOURS_TABLES
      expect(await hours(narrow, `public.${movements}`)).toEqual([
        [r1, 1],
        [r1, 2],
        [r1, 4],
      ])
      for (const from of [
        `public.${totals}`,
        `public.${turnoversMonth}`,
        `public.${movements}_balance(NULL::timestamptz, NULL::text, NULL::uuid)`,
      ]) {
        const column = from.endsWith(turnoversMonth)
          ? `(SELECT region_id, hours_receipt AS hours FROM ${from}) t`
          : from
        expect(await hours(narrow, column), `narrow ${from}`).toEqual([[r1, 7]])
        expect(await hours(full, column), `full ${from}`).toEqual([
          [r1, 7],
          [r2, 24],
        ])
      }
    })
  })
})

/**
 * Сигнатури функцій віртуальних таблиць регістрів моделі та їхніх двійників, як
 * `regprocedure`.
 */
function virtualTableSignatures(model: CompiledModel): string[] {
  return model.contracts.registers.flatMap((r) =>
    r.virtualTables.flatMap((t) =>
      [t.function, ...(t.rows === undefined ? [] : [t.rows])].map(
        (fn) =>
          `${quoteIdent(fn.schema)}.${quoteIdent(fn.name)}(${t.parameters.map((p) => p.type).join(", ")})`
      )
    )
  )
}

describe("register virtual tables: EXECUTE", () => {
  // Мутації: `executeGrants` без відкликання `PUBLIC` — у всіх функціях і
  // лише в одній (`sales_turnovers`).
  it("readers of the register tables execute the functions; PUBLIC and a role without read do not", async () => {
    await withRollback(async (client) => {
      const model = await deploy(client, registersK4())
      const functions = virtualTableSignatures(model)
      expect(functions).toEqual(
        expect.arrayContaining([
          "public.stock_balance(timestamp with time zone, text, uuid, boolean)",
          "public.stock_balance_and_turnovers(timestamp with time zone, timestamp with time zone)",
          "public.sales_turnovers(timestamp with time zone, timestamp with time zone)",
          "public.stock_turnovers_by_period(timestamp with time zone, timestamp with time zone, text)",
          "public.sales_turnovers_by_period(timestamp with time zone, timestamp with time zone, text)",
          "public.stock_balance_rows(timestamp with time zone, text, uuid, boolean)",
          "public.sales_turnovers_rows(timestamp with time zone, timestamp with time zone)",
          "public.stock_turnovers_by_period_rows(timestamp with time zone, timestamp with time zone, text)",
          "public.sales_turnovers_by_period_rows(timestamp with time zone, timestamp with time zone, text)",
        ])
      )
      const roles = PROVIDER_API_ROLES
      const expected = [
        [roles.user, true],
        [PLATFORM_ROLES.command, true],
        [roles.anonymous!, false],
        ["public", false],
      ] as const
      // Матриця «роль × функція»: відкликання, пропущене в одній функції,
      // дає свій рядок, а не губиться в агрегаті по ролі.
      const { rows } = await client.query<{
        role: string
        fn: string
        allowed: boolean
      }>(
        `SELECT r AS role, f AS fn, has_function_privilege(r, f::regprocedure, 'EXECUTE') AS allowed
           FROM unnest($1::text[]) r, unnest($2::text[]) f`,
        [expected.map(([role]) => role), functions]
      )
      const key = (x: { role: string; fn: string }) => `${x.role} ${x.fn}`
      const order = (a: { role: string; fn: string }, b: typeof a) =>
        key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0
      expect([...rows].sort(order)).toEqual(
        expected
          .flatMap(([role, allowed]) =>
            functions.map((fn) => ({ role, fn, allowed }))
          )
          .sort(order)
      )
      // Справжній виклик роллю без читання — відмова доступу, а не порожній результат.
      for (const fn of ["stock_balance", "stock_balance_rows"])
        expect(
          await queryAs(
            client,
            "anonymous",
            claimsFor("anonymous"),
            `SELECT * FROM public.${fn}(NULL::timestamptz, NULL::text, NULL::uuid)`
          ),
          fn
        ).toEqual({ code: "42501" })
    })
  })
})

/**
 * Тіньова схема `schema`: оператори `=` (`numeric` і `text`) і `>=`
 * (`timestamptz`), функція `date_trunc(text, timestamp)` і колляція `"C"`
 * (ICU) тих самих типів і імен, що в `pg_catalog`, але з іншою відповіддю.
 * Під шляхом `schema, pg_catalog` некваліфіковане ім'я тіла взяло б тінь.
 */
async function shadow(client: pg.Client, schema: string): Promise<void> {
  const s = quoteIdent(schema)
  await client.query(`CREATE SCHEMA ${s}`)
  await client.query(
    `CREATE FUNCTION ${s}.not_eq(numeric, numeric) RETURNS boolean LANGUAGE sql IMMUTABLE
       AS 'SELECT NOT ($1 OPERATOR(pg_catalog.=) $2)'`
  )
  await client.query(
    `CREATE OPERATOR ${s}.= (LEFTARG = numeric, RIGHTARG = numeric, FUNCTION = ${s}.not_eq)`
  )
  await client.query(
    `CREATE FUNCTION ${s}.not_eq(text, text) RETURNS boolean LANGUAGE sql IMMUTABLE
       AS 'SELECT NOT ($1 OPERATOR(pg_catalog.=) $2)'`
  )
  await client.query(
    `CREATE OPERATOR ${s}.= (LEFTARG = text, RIGHTARG = text, FUNCTION = ${s}.not_eq)`
  )
  await client.query(
    `CREATE FUNCTION ${s}.gt(timestamptz, timestamptz) RETURNS boolean LANGUAGE sql IMMUTABLE
       AS 'SELECT $1 OPERATOR(pg_catalog.>) $2'`
  )
  await client.query(
    `CREATE OPERATOR ${s}.>= (LEFTARG = timestamptz, RIGHTARG = timestamptz, FUNCTION = ${s}.gt)`
  )
  await client.query(
    `CREATE FUNCTION ${s}.date_trunc(text, timestamp) RETURNS timestamp LANGUAGE sql IMMUTABLE
       AS 'SELECT pg_catalog.date_trunc(''year'', $2)'`
  )
  await client.query(
    `CREATE COLLATION ${s}."C" (provider = icu, locale = 'und')`
  )
}

describe("register virtual tables: the body does not depend on the caller's search_path", () => {
  // Мутації: прибрати кваліфікацію оператора `>=` хвоста, `=` у HAVING,
  // функції `date_trunc` місяця моменту, колляції `"C"` межі реєстратора;
  // `=` умови-ввімкнення гілки за періодичністю.
  it("under a shadowing path the functions return the same rows as under an empty path", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK5a())
      const org = await organization(client)
      const at = ms("2026-02-10T12:00:00Z")
      const doc = recorderId(5)
      const m = (
        label: string,
        period: string | number,
        units: number,
        overrides: Partial<Movement> = {}
      ) =>
        movement({ org_id: org, label }, period, [units * 1000, units * 10], {
          id: recorderId(3),
          ...overrides,
        })
      // Мітки моменту в порядку "C": `Sale` < `act` < `sale`; в ICU —
      // `act` < `sale` < `Sale`. Ключ `z` — нульовий залишок.
      const movements = [
        m("k", "2026-01-10T10:00:00Z", 128),
        m("k", at - 1000, 32),
        m("k", at, 16, { type: "act", id: recorderId(9) }),
        m("k", at, 1, { type: "sale", id: recorderId(1) }),
        m("k", "2026-02-20T10:00:00Z", 64),
        m("k", "2026-03-10T10:00:00Z", 256),
        m("z", "2026-01-05T10:00:00Z", 4),
        m("z", "2026-01-06T10:00:00Z", 4, { receipt: false }),
      ]
      await write(client, STOCK_K5A, movements)
      const schema = testRoleName("k5a_shadow")
      await shadow(client, schema)

      const bound = { type: "Sale", id: doc }
      const calls: [string, Call, Row[]][] = [
        ...FORMS.map((form): [string, Call, Row[]] => [
          `balance ${form} (at, Sale)`,
          balanceCall(STOCK_K5A, at, bound, form),
          balanceOracle(STOCK_K5A, movements, at, bound),
        ]),
        [
          "balance(mid-February)",
          balanceCall(STOCK_K5A, ms("2026-02-15T00:00:00Z")),
          balanceOracle(STOCK_K5A, movements, ms("2026-02-15T00:00:00Z")),
        ],
        [
          "balance_and_turnovers(February 15, March 15)",
          balanceAndTurnoversCall(
            STOCK_K5A,
            ms("2026-02-15T00:00:00Z"),
            ms("2026-03-15T00:00:00Z")
          ),
          balanceAndTurnoversOracle(
            STOCK_K5A,
            movements,
            ms("2026-02-15T00:00:00Z"),
            ms("2026-03-15T00:00:00Z")
          ),
        ],
        ...PERIODICITIES.flatMap((periodicity) =>
          FORMS.map((form): [string, Call, Row[]] => [
            `turnovers_by_period ${form} (at, March 15, ${periodicity})`,
            turnoversByPeriodCall(
              STOCK_K5A,
              at,
              ms("2026-03-15T00:00:00Z"),
              periodicity,
              form
            ),
            turnoversByPeriodOracle(
              STOCK_K5A,
              movements,
              at,
              ms("2026-03-15T00:00:00Z"),
              periodicity
            ),
          ])
        ),
      ]
      const run = async (path: string) => {
        await client.query(`SET LOCAL search_path = ${path}`)
        const rows: Row[][] = []
        for (const [, { sql, params }] of calls)
          rows.push(sorted((await client.query(sql, params)).rows as Row[]))
        return rows
      }
      const empty = await run("''")
      const shadowed = await run(`${quoteIdent(schema)}, pg_catalog`)
      // Тінь жива: некваліфіковані імена тих самих типів беруть її.
      const live = await client.query<Record<string, unknown>>(
        `SELECT '2026-02-10'::timestamptz >= '2026-02-10'::timestamptz AS ge,
                1::numeric = 1::numeric AS eq,
                'a'::text = 'a'::text AS text_eq,
                date_trunc('month', '2026-02-10'::timestamp)::text AS month,
                'Sale' < 'act' COLLATE "C" AS c`
      )
      expect(live.rows).toEqual([
        {
          ge: false,
          eq: false,
          text_eq: false,
          month: "2026-01-01 00:00:00",
          c: false,
        },
      ])
      calls.forEach(([label, , oracle], i) => {
        expect(empty[i], `empty path: ${label}`).toEqual(sorted(oracle))
        expect(shadowed[i], `shadow path: ${label}`).toEqual(sorted(oracle))
      })
      // Літерал: межа `Sale` відрізає обидва рухи моменту (у "C" вони після неї).
      expect(empty[0]).toEqual([
        {
          org_id: org,
          label: "k",
          at: null,
          blob: null,
          amount: null,
          tags: null,
          qty: "160.000",
          cost: "16.00",
        },
      ])
    })
  })
})

describe("register virtual tables: the functions are inlined", () => {
  // Мутація: `STRICT` у функції віртуальної таблиці.
  it("a plan over each virtual table has no Function Scan", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4())
      for (const sql of [
        "SELECT * FROM public.stock_balance('2026-02-10T12:00:00Z', 'sale', 'a0000000-0000-4000-8000-000000000005', true)",
        "SELECT * FROM public.stock_balance_and_turnovers('2026-02-01', '2026-03-15')",
        "SELECT * FROM public.sales_turnovers('2026-02-01', '2026-03-15')",
        "SELECT * FROM public.stock_balance_rows('2026-02-10T12:00:00Z', 'sale', 'a0000000-0000-4000-8000-000000000005', true)",
        "SELECT * FROM public.sales_turnovers_rows('2026-02-01', '2026-03-15')",
        ...PERIODICITIES.flatMap((periodicity) =>
          ["", "_rows"].map(
            (twin) =>
              `SELECT * FROM public.stock_turnovers_by_period${twin}('2026-02-01', '2026-03-15', '${periodicity}')`
          )
        ),
      ]) {
        const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
          `EXPLAIN (FORMAT JSON) ${sql}`
        )
        const nodes = planNodes(rows[0]!["QUERY PLAN"])
        expect(
          nodes.filter((n) => n.type === "Function Scan"),
          sql
        ).toEqual([])
        expect(
          nodes.some((n) => n.relation !== undefined),
          sql
        ).toBe(true)
      }
    })
  })
})

/**
 * Варіант фікстури регістрів з усіма формами typmod мапи типів у ключі `Stock`:
 * `varchar(n)` (`label`), `numeric(p,s)` і `varchar(n)[]`. Спільну
 * фікстуру не змінює.
 */
function registersTypmod(): Map<string, string> {
  const files = registersK4()
  const path = "accumulation-registers/Stock/Stock.meta.json"
  const stock = JSON.parse(files.get(path)!) as { dimensions: unknown[] }
  stock.dimensions.push(
    attribute("price", { type: "Numeric", precision: 10, scale: 2 }),
    attribute("codes", { type: "String", length: 8, array: true })
  )
  files.set(path, JSON.stringify(stock))
  return files
}

/** Регістр контракту моделі за таблицею рухів. */
function registerOf(model: CompiledModel, movements: string): RegisterContract {
  const found = model.contracts.registers.find(
    (r) => r.movements.name === movements
  )
  if (found === undefined) throw new Error(`no register ${movements}`)
  return found
}

/**
 * Загальний план запиту (шлях функції з параметрами): `PREPARE` +
 * `plan_cache_mode = force_generic_plan` + `EXPLAIN EXECUTE` з літералами.
 * `EXPLAIN` зі зв'язаними значеннями дав би custom-план. `options` з
 * `ANALYZE` виконують запит: план `turnoversByPeriod` містить кожну гілку, а
 * яка з них читала, видно лише з виконання.
 */
async function genericPlan(
  client: pg.Client,
  types: readonly string[],
  sql: string,
  args: readonly string[],
  options = "FORMAT JSON"
): Promise<PlanNode[]> {
  const name = `k5a_${randomUUID().replaceAll("-", "")}`
  await client.query(`PREPARE ${name}(${types.join(", ")}) AS ${sql}`)
  try {
    await client.query("SET LOCAL plan_cache_mode = force_generic_plan")
    const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
      `EXPLAIN (${options}) EXECUTE ${name}(${args.join(", ")})`
    )
    return planNodes(rows[0]!["QUERY PLAN"])
  } finally {
    // Підготовлений оператор живе в сесії, а не в транзакції.
    await client.query(`DEALLOCATE ${name}`).catch(() => undefined)
  }
}

/** Вузли читання таблиці `relation`; їх рівно `count` — по одному на гілку. */
function scans(
  nodes: readonly PlanNode[],
  relation: string,
  count: number,
  label: string
): PlanNode[] {
  const found = nodes.filter((n) => n.relation === relation)
  expect(found.length, `${label}: branches over ${relation}`).toBe(count)
  return found
}

const aggregates = (nodes: readonly PlanNode[]) =>
  nodes.filter((n) => n.type.includes("Aggregate")).length

/**
 * `fn` від ролі запиту з `sub` користувача в точці збереження: кілька
 * операторів (`PREPARE`, `EXPLAIN EXECUTE`) під однією роллю; відкат точки
 * повертає власника.
 */
async function asUser<T>(
  client: pg.Client,
  user: string,
  fn: () => Promise<T>
): Promise<T> {
  await client.query("SAVEPOINT as_user")
  try {
    await asRole(client, "user", claimsFor("user", user))
    return await fn()
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT as_user")
  }
}

const literal = (client: pg.Client, value: string) =>
  client.escapeLiteral(value)

describe("register virtual tables: the function path narrows by key code through the code indexes", () => {
  // Мутації: індекс коду без приведення колонки з typmod (`keyCodeExpression`);
  // гілка проєктує колонку ключа виразом (`COALESCE`); функція `STRICT`.
  it("every branch of balance and balance_and_turnovers reads a key code index in a generic plan; index keys round-trip", async () => {
    await withRollback(async (client) => {
      const model = await deploy(client, registersTypmod())
      await client.query(
        `INSERT INTO public.organization (id) SELECT gen_random_uuid() FROM generate_series(1, 200)`
      )
      // 200 тенантів × 100 ключів × 12 місяців × 2 рухи (обсяг плану): без
      // індексу коду звуження читало б усе.
      await client.query(
        `WITH s AS (INSERT INTO public.sale (id, org_id, date, posted) SELECT gen_random_uuid(), id, now(), true FROM public.organization RETURNING id, org_id)
         INSERT INTO public.stock (org_id, period, recorder_type, recorder_id, line_number, movement_type, label, at, blob, amount, tags, price, codes, qty)
         SELECT s.org_id, make_timestamptz(2026, m, 10 + 5 * h, 12, 0, 0, 'UTC'), 'sale', s.id, ((m - 1) * 2 + h) * 100 + g,
                CASE WHEN h = 0 THEN 'Receipt' ELSE 'Expense' END, 'k' || g,
                make_timestamptz(2026, 1, 1, 0, 0, 0, 'UTC') + g * interval '1 day', pg_catalog.convert_to('b' || g, 'UTF8'),
                g, ARRAY['t' || g], g / 100.0, ARRAY['c' || g], CASE WHEN h = 0 THEN 3 ELSE 1 END
           FROM s, generate_series(1, 100) g, generate_series(1, 12) m, generate_series(0, 1) h`
      )
      await client.query(
        "ANALYZE public.stock, public.stock_totals, public.stock_turnovers_month"
      )
      const register = registerOf(model, "stock")
      const keyCode = register.keyCode!
      const table = (kind: string) =>
        register.virtualTables.find((t) => t.kind === kind)!
      // Умова — з контракту: функція коду над колонками ключа результату.
      const code = (alias: string, key: readonly string[]) =>
        `${quoteIdent(keyCode.schema)}.${quoteIdent(keyCode.name)}(${key.map((k) => `${alias}.${quoteIdent(k)}`).join(", ")})`
      const totalsKey = table("balance").key
      const codes = (
        await client.query<{ code: string }>(
          `SELECT ${code("t", totalsKey)} AS code FROM public.stock_totals t LIMIT 3`
        )
      ).rows.map((r) => literal(client, r.code))
      expect(codes).toHaveLength(3)
      const array = `ARRAY[${codes.join(", ")}]::text[]`
      const fn = keyCode.name

      const cases: [string, PlanNode[], Record<string, number>][] = [
        [
          "balance",
          await genericPlan(
            client,
            ["timestamptz", "text", "uuid", "boolean", "text[]"],
            `SELECT * FROM public.stock_balance($1, $2, $3, $4) b WHERE ${code("b", table("balance").key)} = ANY ($5)`,
            [
              literal(client, "2026-06-15T12:00:00Z"),
              literal(client, "sale"),
              literal(client, recorderId(5)),
              "true",
              array,
            ]
          ),
          { stock_totals: 1, stock_turnovers_month: 1, stock: 1 },
        ],
        [
          "balance_and_turnovers",
          await genericPlan(
            client,
            ["timestamptz", "timestamptz", "text[]"],
            `SELECT * FROM public.stock_balance_and_turnovers($1, $2) b WHERE ${code("b", table("balanceAndTurnovers").key)} = ANY ($3)`,
            [
              literal(client, "2026-03-15T12:00:00Z"),
              literal(client, "2026-08-15T12:00:00Z"),
              array,
            ]
          ),
          { stock_totals: 1, stock_turnovers_month: 2, stock: 3 },
        ],
      ]
      // Ознака загального плану — `$n`, а не літерал, в умові індексу.
      const narrowed = new RegExp(`${fn}\\(.*\\) = ANY \\(\\$\\d+\\)`)
      for (const [label, nodes, counts] of cases)
        for (const [relation, count] of Object.entries(counts))
          for (const scan of scans(nodes, relation, count, label)) {
            const where = `${label}: ${relation} ${scan.type}`
            expect(scan.arms.length, where).toBeGreaterThan(0)
            for (const arm of scan.arms) {
              expect(arm.index, where).toContain("simetra_key_code")
              expect(arm.condition, where).toMatch(narrowed)
            }
          }

      // Ключі індексів коду в друці Postgres дорівнюють знімку: інакше кожен
      // план перестворював би індекс.
      await client.query("SET LOCAL search_path = ''")
      const { rows } = await client.query<{ name: string; key: string }>(
        `SELECT ic.relname AS name, pg_get_indexdef(i.indexrelid, 1, false) AS key
           FROM pg_catalog.pg_index i
           JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
           JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = 'public' AND i.indkey[0] = 0
            AND t.relname IN ('stock', 'stock_totals', 'stock_turnovers_month')
          ORDER BY 1`
      )
      const expected = model.physical.tables
        .filter((t) =>
          ["stock", "stock_totals", "stock_turnovers_month"].includes(t.name)
        )
        .flatMap((t) => t.indexes)
        .flatMap((index) => {
          const key = index.keys[0]!
          return "expression" in key
            ? [{ name: index.name, key: key.expression }]
            : []
        })
        .sort((a, b) => (a.name < b.name ? -1 : 1))
      expect(expected).toHaveLength(3)
      expect(rows).toEqual(expected)
    })
  }, 300_000)
})

describe("register virtual tables: a reader under RLS narrows by dimensions", () => {
  // Мутації: умова виміру через функцію, що не leakproof (`::text`); гілка
  // проєктує колонку ключа виразом (`COALESCE`).
  it("totals and turnovers take the dimension into the index condition in a generic plan, the tail in a custom plan; narrowing by key code stays a filter", async () => {
    await withRollback(async (client) => {
      await deployRights(client, await rightsModel())
      await client.query(
        `INSERT INTO public.organization (id) SELECT gen_random_uuid() FROM generate_series(1, 200)`
      )
      await client.query(
        `INSERT INTO public.region (id, org_id) SELECT gen_random_uuid(), o.id FROM public.organization o, generate_series(1, 100)`
      )
      // 200 тенантів × 100 регіонів × 12 місяців × 2 рухи (обсяг плану).
      await client.query(
        `INSERT INTO public.${HOURS_TABLES.movements} (org_id, period, recorder_type, recorder_id, line_number, active, movement_type, region_id, hours)
         SELECT r.org_id, make_timestamptz(2026, m, 10 + 5 * h, 12, 0, 0, 'UTC'), 'task_report', r.id, (m - 1) * 2 + h + 1, true,
                CASE WHEN h = 0 THEN 'Receipt' ELSE 'Expense' END, r.id, CASE WHEN h = 0 THEN 3 ELSE 1 END
           FROM public.region r, generate_series(1, 12) m, generate_series(0, 1) h`
      )
      await client.query(
        `ANALYZE public.${HOURS_TABLES.movements}, public.${HOURS_TABLES.totals}, public.${HOURS_TABLES.turnoversMonth}`
      )
      const org = (
        await client.query<{ id: string }>(
          "SELECT id FROM public.organization ORDER BY id LIMIT 1"
        )
      ).rows[0]!.id
      const regions = (
        await client.query<{ id: string }>(
          "SELECT id FROM public.region WHERE org_id = $1 ORDER BY id LIMIT 2",
          [org]
        )
      ).rows.map((r) => r.id) as [string, string]
      const readers = await seedReaders(client, org, regions)
      const balanceArgs = [
        literal(client, "2026-06-15T12:00:00Z"),
        literal(client, "doc"),
        literal(client, regions[0]),
        "true",
      ]
      const balanceTypes = ["timestamptz", "text", "uuid", "boolean"]
      const counts = {
        [HOURS_TABLES.totals]: 1,
        [HOURS_TABLES.turnoversMonth]: 1,
        [HOURS_TABLES.movements]: 1,
      }

      const dimensionOf = (fn: string) =>
        `SELECT * FROM public.${HOURS_TABLES.movements}_${fn}($1, $2, $3, $4) b WHERE b.org_id = $5 AND b.region_id = $6`
      const dimensionSql = dimensionOf("balance")
      // Загальний план — лише параметр `$n`; custom-план — літерал значення.
      const dimensionArms = (scan: PlanNode, where: string, value: RegExp) => {
        expect(scan.arms.length, where).toBeGreaterThan(0)
        expect(
          scan.arms.some((arm) =>
            new RegExp(`region_id = ${value.source}`).test(arm.condition)
          ),
          where
        ).toBe(true)
      }
      const genericOf = (sql: string) =>
        asUser(client, readers.narrow, () =>
          genericPlan(client, [...balanceTypes, "uuid", "uuid"], sql, [
            ...balanceArgs,
            literal(client, org),
            literal(client, readers.r1),
          ])
        )
      const generic = await genericOf(dimensionSql)
      const twin = await genericOf(dimensionOf("balance_rows"))
      for (const [label, plan] of [
        ["generic", generic],
        ["generic twin", twin],
      ] as const)
        for (const relation of [
          HOURS_TABLES.totals,
          HOURS_TABLES.turnoversMonth,
        ])
          for (const scan of scans(plan, relation, 1, label))
            dimensionArms(scan, `${label}: ${relation} ${scan.type}`, /\$\d+/)
      // Двійник розгортається до самих гілок: згортання за повним ключем лишається
      // тільки у функції. Умова запиту й політика читача — у кожній гілці.
      expect(aggregates(generic)).toBe(1)
      expect(aggregates(twin)).toBe(0)
      for (const relation of Object.keys(counts))
        for (const scan of scans(twin, relation, 1, "twin")) {
          const where = `twin: ${relation} ${scan.type}`
          const conditions = [
            ...scan.arms.map((arm) => arm.condition),
            scan.filter ?? "",
          ].join("\n")
          expect(conditions, where).toMatch(/region_id = \$6/)
          expect(conditions, where).toMatch(/region_id = ANY \(\(InitPlan/)
        }
      // Обороти за періодом: краї, цілі місяці, день і документ — теж кожна.
      const periodTwin = await asUser(client, readers.narrow, () =>
        genericPlan(
          client,
          ["timestamptz", "timestamptz", "text", "uuid", "uuid"],
          `SELECT * FROM public.${HOURS_TABLES.movements}_turnovers_by_period_rows($1, $2, $3) b WHERE b.org_id = $4 AND b.region_id = $5`,
          [
            literal(client, "2026-03-12T00:00:00Z"),
            literal(client, "2026-08-20T00:00:00Z"),
            literal(client, "month"),
            literal(client, org),
            literal(client, readers.r1),
          ]
        )
      )
      expect(aggregates(periodTwin)).toBe(0)
      for (const [relation, count] of [
        [HOURS_TABLES.turnoversMonth, 1],
        [HOURS_TABLES.movements, 4],
      ] as const)
        for (const scan of scans(periodTwin, relation, count, "period twin")) {
          const where = `period twin: ${relation} ${scan.type}`
          const conditions = [
            ...scan.arms.map((arm) => arm.condition),
            scan.filter ?? "",
          ].join("\n")
          expect(conditions, where).toMatch(/region_id = \$5/)
          expect(conditions, where).toMatch(/region_id = ANY \(\(InitPlan/)
        }
      // Хвіст — у custom-плані: загальний план хвоста бере `(носій, period)`,
      // вимір лише у `Filter` (бенч і рішення — #669).
      const custom = await asUser(client, readers.narrow, async () => {
        const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
          `EXPLAIN (FORMAT JSON) ${dimensionSql}`,
          ["2026-06-15T12:00:00Z", "doc", regions[0], true, org, readers.r1]
        )
        return planNodes(rows[0]!["QUERY PLAN"])
      })
      for (const scan of scans(custom, HOURS_TABLES.movements, 1, "custom"))
        dimensionArms(
          scan,
          `custom: ${HOURS_TABLES.movements} ${scan.type}`,
          /'[^']+'::uuid/
        )

      // регістри «Тригер підсумків»: функція коду не leakproof — під RLS вона
      // лише фільтр.
      const keyCode = `public.${HOURS_TABLES.movements}_simetra_key_code`
      const code = (
        await client.query<{ code: string }>(
          `SELECT ${keyCode}($1::uuid, $2::uuid) AS code`,
          [org, readers.r1]
        )
      ).rows[0]!.code
      const byCode = await asUser(client, readers.narrow, () =>
        genericPlan(
          client,
          [...balanceTypes, "text[]"],
          `SELECT * FROM public.${HOURS_TABLES.movements}_balance($1, $2, $3, $4) b WHERE ${keyCode}(b.org_id, b.region_id) = ANY ($5)`,
          [...balanceArgs, `ARRAY[${literal(client, code)}]::text[]`]
        )
      )
      for (const [relation, count] of Object.entries(counts))
        for (const scan of scans(byCode, relation, count, "code")) {
          const where = `code: ${relation} ${scan.type}`
          expect(
            scan.arms.filter((arm) =>
              arm.condition.includes("simetra_key_code")
            ),
            where
          ).toEqual([])
          expect(scan.filter ?? "", where).toContain("simetra_key_code")
        }

      // Періодичність — параметр, тож план один на всі: рухи й місяці того
      // самого відрізка читає лише своя гілка, решта не виконується. Обсяг
      // тенанта: 100 регіонів, рухи 10 і 15 числа кожного місяця.
      const [stored, moved] = [
        HOURS_TABLES.turnoversMonth,
        HOURS_TABLES.movements,
      ]
      // Березень з 12-го — рух 15-го; серпень до 20-го — обидва; між ними
      // чотири цілі місяці з оборотів.
      const whole = { [stored]: [400], [moved]: [100, 200] }
      const byDay = { [stored]: [], [moved]: [1100] }
      const reading = [
        ["month", whole],
        ["quarter", whole],
        ["year", whole],
        ["day", byDay],
        ["recorder", byDay],
      ] as const
      for (const [periodicity, reads, suffix] of reading.flatMap(
        ([periodicity, reads]) => [
          [periodicity, reads, ""] as const,
          [periodicity, reads, "_rows"] as const,
        ]
      )) {
        const label = `${periodicity}${suffix}`
        const plan = await asUser(client, readers.full, () =>
          genericPlan(
            client,
            ["timestamptz", "timestamptz", "text", "uuid"],
            `SELECT * FROM public.${moved}_turnovers_by_period${suffix}($1, $2, $3) t WHERE t.org_id = $4`,
            [
              literal(client, "2026-03-12T00:00:00Z"),
              literal(client, "2026-08-20T00:00:00Z"),
              literal(client, periodicity),
              literal(client, org),
            ],
            "ANALYZE, FORMAT JSON"
          )
        )
        expect(
          plan.filter((n) => n.type === "Function Scan" && n.loops !== 0),
          label
        ).toEqual([])
        expect(aggregates(plan), label).toBe(suffix === "" ? 1 : 0)
        for (const [relation, rows] of Object.entries(reads)) {
          const where = `${label}: ${relation}`
          const executed = plan.filter(
            (n) => n.relation === relation && n.loops! > 0
          )
          expect(
            executed.map((n) => n.rows! * n.loops!).sort((a, b) => a - b),
            where
          ).toEqual(rows)
          // Межі рухів — в умові індексу параметром: інакше гілка читала б усю
          // історію тенанта. Гілка місяців — та сама, що в `turnovers`: межі
          // там фільтр над індексом за носієм.
          const bound = relation === moved ? /period .*\$\d/ : /org_id = \$4/
          for (const scan of executed)
            expect(
              scan.arms.some((arm) => bound.test(arm.condition)),
              `${where} ${scan.type}`
            ).toBe(true)
        }
      }
    })
  }, 300_000)
})

const SLICE_TABLE = "region_rate"
const SLICE_READER_ID = uuid(99201)

/**
 * Періодичний регістр відомостей з виміром кожної форми умови: посилання (він
 * же вимір доступу), рядок з довжиною (typmod дає `RelabelType` над колонкою) і
 * пара, чия мітка в таблиці має колляцію `"C"`, а в результаті функції — типову.
 * Читає його лише роль з обсягом виміру.
 */
const sliceLayer = (): Layer => ({
  "information-registers/RegionRate/RegionRate.meta.json": {
    id: uuid(99202),
    kind: "InformationRegister",
    name: "RegionRate",
    physicalName: SLICE_TABLE,
    kindLabel: SLICE_TABLE,
    scope: "org",
    periodicity: "Day",
    access: [{ attribute: "region", dimension: "region" }],
    dimensions: [
      refAttribute(99203, "region", "region_id", {
        kind: "Catalog",
        name: "Region",
      }),
      attribute("code", { type: "String", length: 20 }),
      attribute("holder", {
        type: "Ref",
        allowedTypes: objects(["Catalog", "Region"], ["Catalog", "Project"]),
      }),
    ],
    resources: [
      attribute("rate", { type: "Numeric", precision: 10, scale: 2 }),
    ],
  },
  [ROLE_FILE("RegionRateReader")]: role(
    SLICE_READER_ID,
    "RegionRateReader",
    { scopeKind: "org" },
    {
      grants: [
        grant(objects(["InformationRegister", "RegionRate"]), ["read"], {
          dimension: "region",
        }),
      ],
    }
  ),
})

describe("register virtual tables: a condition on a dimension of the slice reaches the record key index under RLS", () => {
  // Мутації: зріз проєктує вираз (`COALESCE`) замість колонки одного виміру —
  // `region_id`, `code`, `holder_id`.
  it("a reference, a string with a length, a pair and an empty dimension are index conditions in a generic and a custom plan", async () => {
    await withRollback(async (client) => {
      await deployRights(client, await rightsModel(sliceLayer()))
      await client.query(
        `INSERT INTO public.organization (id) SELECT gen_random_uuid() FROM generate_series(1, 200)`
      )
      await client.query(
        `INSERT INTO public.region (id, org_id) SELECT gen_random_uuid(), o.id FROM public.organization o, generate_series(1, 10)`
      )
      // 200 тенантів × 10 регіонів × 20 ключів × 6 дат (обсяг плану); у ключа
      // 20 порожній рядок, у ключа 19 — порожня пара.
      await client.query(
        `INSERT INTO public.${SLICE_TABLE} (org_id, region_id, code, holder_type, holder_id, period, rate)
         SELECT k.org_id, k.region_id, k.code, k.holder_type, k.holder_id, make_timestamptz(2026, m, 1, 0, 0, 0, 'UTC'), m
           FROM (SELECT r.org_id, r.id AS region_id, CASE WHEN g < 20 THEN 'k' || g END AS code,
                        CASE WHEN g <> 19 THEN 'region' END AS holder_type, CASE WHEN g <> 19 THEN gen_random_uuid() END AS holder_id
                   FROM public.region r, generate_series(1, 20) g) k, generate_series(1, 6) m`
      )
      await client.query(`ANALYZE public.${SLICE_TABLE}`)

      const org = (
        await client.query<{ id: string }>(
          "SELECT id FROM public.organization ORDER BY id LIMIT 1"
        )
      ).rows[0]!.id
      const regions = (
        await client.query<{ id: string }>(
          "SELECT id FROM public.region WHERE org_id = $1 ORDER BY id LIMIT 2",
          [org]
        )
      ).rows.map((r) => r.id)
      const reader = await signUp(client)
      const member = randomUUID()
      await seedRow(client, "org_member", {
        id: member,
        org_id: org,
        user_id: reader,
      })
      await seedRow(client, "org_role_assignments", {
        org_id: org,
        ...assignmentRow(member, { archetype: SLICE_READER_ID }),
      })
      for (const id of regions)
        await seedRow(client, "member_region", {
          org_id: org,
          member_id: member,
          region_id: id,
        })
      const holder = (
        await client.query<{ id: string }>(
          `SELECT holder_id AS id FROM public.${SLICE_TABLE} WHERE region_id = $1 AND code = 'k1' LIMIT 1`,
          [regions[0]]
        )
      ).rows[0]!.id

      const at = "2026-03-15T00:00:00Z"
      const slice = (where: string) =>
        `SELECT * FROM public.${SLICE_TABLE}_slice_last($1) t${where} ORDER BY t.org_id, t.region_id, t.code, t.holder_type, t.holder_id LIMIT 200`
      // Обсяг діє: з десяти регіонів тенанта читач бачить ключі двох, по
      // одному запису на ключ.
      const visible = await readAs(client, reader, {
        sql: slice(""),
        params: [at],
      })
      expect(visible).toHaveLength(40)
      expect(new Set(visible.map((r) => r.region_id))).toEqual(new Set(regions))

      const explain = async (where: string, types: string[], args: string[]) =>
        asUser(client, reader, async () => {
          const generic = await genericPlan(
            client,
            ["timestamptz", ...types],
            slice(where),
            [at, ...args].map((arg) => literal(client, arg))
          )
          await client.query("SET LOCAL plan_cache_mode = force_custom_plan")
          const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
            `EXPLAIN (FORMAT JSON) ${slice(where)}`,
            [at, ...args]
          )
          return { generic, custom: planNodes(rows[0]!["QUERY PLAN"]) }
        })
      // Умова запиту — рівність параметру чи літералу: політика обсягу сама
      // додає `region_id = ANY (…)`, тож імені колонки замало.
      const cases: {
        label: string
        where: string
        types: string[]
        args: string[]
        generic: RegExp
        custom: RegExp
      }[] = [
        {
          label: "reference",
          where: " WHERE t.region_id = $2",
          types: ["uuid"],
          args: [regions[0]!],
          generic: /\(region_id = \$2\)/,
          custom: new RegExp(`\\(region_id = '${regions[0]}'::uuid\\)`),
        },
        {
          label: "string with a length",
          where: " WHERE t.code = $2",
          types: ["text"],
          args: ["k1"],
          generic: /\(\(code\)::text = \$2\)/,
          custom: /\(\(code\)::text = 'k1'::text\)/,
        },
        {
          label: "pair",
          where: " WHERE (t.holder_type = $2 AND t.holder_id = $3)",
          types: ["text", "uuid"],
          args: ["region", holder],
          generic: /\(holder_id = \$3\)/,
          custom: new RegExp(`\\(holder_id = '${holder}'::uuid\\)`),
        },
        {
          label: "empty reference",
          where: " WHERE t.region_id IS NULL",
          types: [],
          args: [],
          generic: /\(region_id IS NULL\)/,
          custom: /\(region_id IS NULL\)/,
        },
        {
          label: "empty string",
          where: " WHERE t.code IS NULL",
          types: [],
          args: [],
          generic: /\(\(code\)::character varying IS NULL\)/,
          custom: /\(\(code\)::character varying IS NULL\)/,
        },
        {
          label: "empty pair",
          where: " WHERE (t.holder_type IS NULL AND t.holder_id IS NULL)",
          types: [],
          args: [],
          generic: /\(holder_id IS NULL\)/,
          custom: /\(holder_id IS NULL\)/,
        },
      ]
      const control = await explain("", [], [])
      for (const { label, where, types, args, ...expected } of cases) {
        const plans = await explain(where, types, args)
        for (const mode of ["generic", "custom"] as const) {
          const name = `${label}: ${mode}`
          // Скан таблиці в плані й означає, що функцію вбудовано.
          expect(
            plans[mode].filter((n) => n.type === "Function Scan"),
            name
          ).toEqual([])
          const conditions = (nodes: PlanNode[]) =>
            scans(nodes, SLICE_TABLE, 1, name).flatMap((scan) =>
              scan.arms.map((arm) => arm.condition)
            )
          expect(conditions(plans[mode]).join("\n"), name).toMatch(
            expected[mode]
          )
          expect(
            conditions(control[mode]).join("\n"),
            `no where: ${name}`
          ).not.toMatch(expected[mode])
        }
      }
    })
  }, 300_000)
})
