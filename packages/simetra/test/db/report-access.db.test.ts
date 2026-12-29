import { randomUUID } from "node:crypto"
import type pg from "pg"
import { buildRuntimeCatalog } from "simetra/compiler"
import {
  NAMED_PERIODS,
  type Filter,
  type NamedPeriod,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  ANNOUNCEMENT_FILE,
  HOURS_TABLES,
  PROJECT_FILE,
  ROLE_FILE,
  adminRoles,
  compileRights,
  grant,
  objects,
  policyDomain,
  role,
  writeRoles,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import {
  HOURS_REPORT,
  HOURS_REPORT_ID,
  PLATFORM_REPORT,
  PLATFORM_REPORT_ID,
  rightsReports,
  teamReport,
} from "../../src/compiler/__tests__/fixtures/rights-report"
import { uuid } from "../../src/compiler/__tests__/helpers"
import { nested } from "../../src/model/__tests__/report-tree"
import type { ReadStatementRunner } from "../../src/server/read"
import {
  prepareReport,
  reportCrossing,
  type ResolvedReport,
} from "../../src/server/report"
import {
  judgeReport,
  reportMoments,
  type ReportAccess,
  type ReportMoments,
} from "../../src/server/report-access"
import { reportNumbers } from "../../src/server/report-numbers"
import { signUp } from "./auth"
import { asRole } from "./connection"
import { planNodes, scansOf } from "./explain-plan"
import {
  actorClaims,
  assignmentRow,
  deploy,
  inMaintenance,
  insert,
  principalsLayer,
  profileLayer,
} from "./rights-seed"
import { taggedModelDatabase } from "./tagged-model-database"

/**
 * Суд, звуження й межі періоду звіту (спека звітів §5.4 «Період», §6, §5.7
 * кейси 5–8) над планом груп, у транзакції `REPEATABLE READ READ ONLY` під
 * роллю запиту. DB, бо факти прав, RLS і план запиту дає лише Postgres.
 * `runtime.report` ще немає: тест іде тими самими кроками, що й він.
 */

const VIEWS_FILE = "accumulation-registers/Views/Views.meta.json"
const HOURS_FILE = "reports/HoursReport/HoursReport.meta.json"
const PLATFORM_FILE = "reports/PlatformReport/PlatformReport.meta.json"
const VIEWS_REPORT_ID = uuid(50_900)
const VIEWS_REPORT = objects(["Report", "ViewsReport"])
const HOURS = objects(["AccumulationRegister", "TaskHours"])
const VIEWS = objects(["AccumulationRegister", "Views"])

/** Поля «регіон» і «тенант» та показники оборотного й кінцевого значень. */
const hoursBody = (n: number) => ({
  fields: [
    { id: uuid(n), name: "key", from: { source: "region" } },
    { id: uuid(n + 1), name: "tenant", from: { source: "org" } },
  ],
  measures: [
    {
      id: uuid(n + 2),
      name: "closing",
      source: "source",
      resource: "hours",
      value: "closing",
    },
    {
      id: uuid(n + 3),
      name: "receipt",
      source: "source",
      resource: "hours",
      value: "receipt",
    },
  ],
})

function reportLayer(): Layer {
  const reports = rightsReports()
  const views = teamReport()
  const viewsReport = views["reports/TeamReport/TeamReport.meta.json"] as object
  return {
    [PROJECT_FILE]: { timezone: "Europe/Kyiv" },
    [HOURS_FILE]: { ...(reports[HOURS_FILE] as object), ...hoursBody(50_910) },
    [PLATFORM_FILE]: {
      ...(reports[PLATFORM_FILE] as object),
      ...hoursBody(50_920),
    },
    // Скоуплений звіт над нескоупленим регістром.
    "reports/ViewsReport/ViewsReport.meta.json": {
      ...viewsReport,
      id: VIEWS_REPORT_ID,
      name: "ViewsReport",
      kindLabel: "views_report",
      scope: "org",
    },
    [VIEWS_FILE]: views[VIEWS_FILE],
    [ANNOUNCEMENT_FILE]: views[ANNOUNCEMENT_FILE],
  } as Layer
}

const ROLES = {
  use: [50_930, "org", [grant(HOURS_REPORT, ["use"], "any")]],
  read: [50_931, "org", [grant(HOURS, ["read"], "any")]],
  readRegion: [
    50_932,
    "org",
    [grant(HOURS, ["read"], { dimension: "region" })],
  ],
  useViews: [50_933, "org", [grant(VIEWS_REPORT, ["use"], "any")]],
  readViews: [50_934, "org", [grant(VIEWS, ["read"], "any")]],
  usePlatform: [50_935, "global", [grant(PLATFORM_REPORT, ["use"], "any")]],
  globalViews: [50_936, "global", [grant(VIEWS, ["read"], "any")]],
} as const satisfies Record<string, [number, "org" | "global", unknown[]]>
type RoleName = keyof typeof ROLES

const roleLayer = (): Layer =>
  Object.fromEntries(
    Object.entries(ROLES).map(([key, [n, level, grants]]) => {
      const name = `Report${key[0]!.toUpperCase()}${key.slice(1)}`
      const on = level === "org" ? { scopeKind: "org" } : "global"
      return [ROLE_FILE(name), role(uuid(n), name, on, { grants: [...grants] })]
    })
  )

/** Ролі користувача в кожному тенанті; `global` — глобальні. */
const USERS: Record<
  string,
  Partial<Record<"A" | "B" | "global", RoleName[]>>
> = {
  useA: { A: ["use", "read"], B: ["read"] },
  noUse: { A: ["read"], B: ["read"] },
  noRead: { A: ["use"], B: ["use"] },
  readA: { A: ["use", "read"], B: ["use"] },
  both: { A: ["use", "read"], B: ["use", "read"] },
  region: { A: ["use", "readRegion"] },
  viewsNone: { A: ["useViews"] },
  viewsOtherScope: { A: ["useViews"], B: ["readViews"] },
  viewsGlobal: { A: ["useViews"], global: ["globalViews"] },
  platform: { A: ["read"], B: ["read"], global: ["usePlatform"] },
  platformNoRead: { A: [], global: ["usePlatform"] },
}

const db = taggedModelDatabase("report_access")
const ids: Record<string, string> = {}
const key = (name: string) => {
  const id = ids[name]
  if (id === undefined) throw new Error(`unknown seed key ${name}`)
  return id
}
const nameOf = (id: string) =>
  Object.keys(ids).find((name) => ids[name] === id) ?? id
let client: pg.Client
let catalog: RuntimeCatalog

/**
 * Рухи: кожен — свій десятковий розряд, тож зайвий чи втрачений видно з самого
 * числа. Один стоїть поза періодом кейсів.
 */
const MOVEMENTS: [
  org: string,
  region: string,
  period: string,
  hours: number,
][] = [
  ["A", "a1", "2026-03-05T10:00:00Z", 1],
  ["A", "a2", "2026-03-06T10:00:00Z", 10],
  ["B", "b1", "2026-03-07T10:00:00Z", 100],
  ["C", "c1", "2026-03-08T10:00:00Z", 1000],
  ["A", "a1", "2026-05-01T10:00:00Z", 10000],
]

beforeAll(async () => {
  await db.create()
  client = await db.connect()
  const { diagnostics, model } = await compileRights(
    policyDomain(
      writeRoles(),
      adminRoles(),
      profileLayer(),
      principalsLayer(),
      reportLayer(),
      roleLayer()
    )
  )
  expect(diagnostics).toEqual([])
  catalog = buildRuntimeCatalog(model!)
  await client.query("BEGIN")
  await deploy(client, model!)
  const doc: Record<string, string> = {}
  for (const org of ["A", "B", "C"]) {
    ids[org] = randomUUID()
    await insert(client, "organization", { id: key(org) })
    doc[org] = randomUUID()
    await insert(client, "task_report", {
      id: doc[org],
      org_id: key(org),
      date: "2026-03-01T00:00:00Z",
      posted: true,
    })
  }
  for (const [i, [org, region, period, hours]] of MOVEMENTS.entries()) {
    if (ids[region] === undefined) {
      ids[region] = randomUUID()
      await insert(client, "region", { id: key(region), org_id: key(org) })
    }
    await insert(client, HOURS_TABLES.movements, {
      org_id: key(org),
      period,
      recorder_type: "task_report",
      recorder_id: doc[org],
      line_number: i + 1,
      active: true,
      movement_type: "Receipt",
      region_id: key(region),
      hours,
    })
  }
  // Рух нескоупленого регістра: порожня сума не відрізнила б відкритого джерела
  // від рядків, схованих RLS.
  const announcement = randomUUID()
  await insert(client, "announcement", {
    id: announcement,
    date: "2026-03-01T00:00:00Z",
    posted: true,
  })
  await insert(client, "views", {
    period: "2026-03-09T10:00:00Z",
    recorder_type: "announcement",
    recorder_id: announcement,
    line_number: 1,
    active: true,
    movement_type: "Receipt",
    page: "home",
    views: 7,
  })
  for (const [user, roles] of Object.entries(USERS)) {
    ids[user] = await signUp(client)
    for (const org of ["A", "B"] as const) {
      const own = roles[org]
      if (own === undefined) continue
      const member = randomUUID()
      await inMaintenance(client, () =>
        insert(client, "org_member", {
          id: member,
          org_id: key(org),
          user_id: key(user),
        })
      )
      for (const name of own)
        await insert(client, "org_role_assignments", {
          org_id: key(org),
          ...assignmentRow(member, { archetype: uuid(ROLES[name][0]) }),
        })
      if (user === "region")
        await insert(client, "member_region", {
          org_id: key(org),
          member_id: member,
          region_id: key("a1"),
        })
    }
    for (const name of roles.global ?? [])
      await insert(
        client,
        "global_role_assignments",
        assignmentRow(key(user), { archetype: uuid(ROLES[name][0]) })
      )
  }
  await client.query("COMMIT")
  // Обсяг для кейса 6: на малій таблиці план узяв би `Seq Scan` за будь-якої
  // форми умови. Тенанти чужі, тож чисел решти кейсів не міняють.
  await client.query(
    "INSERT INTO public.organization (id) SELECT gen_random_uuid() FROM generate_series(1, 100)"
  )
  await client.query(
    `INSERT INTO public.region (id, org_id)
     SELECT gen_random_uuid(), o.id FROM public.organization o, generate_series(1, 20)
      WHERE o.id <> ALL ($1::uuid[])`,
    [[key("A"), key("B"), key("C")]]
  )
  await client.query("BEGIN")
  await client.query(
    `INSERT INTO public.task_report (id, org_id, date, posted)
     SELECT r.id, r.org_id, '2026-01-01Z', true FROM public.region r
      WHERE r.org_id <> ALL ($1::uuid[])`,
    [[key("A"), key("B"), key("C")]]
  )
  await client.query(
    `INSERT INTO public.${HOURS_TABLES.movements} (org_id, period, recorder_type, recorder_id, line_number, active, movement_type, region_id, hours)
     SELECT r.org_id, make_timestamptz(2026, m, 10, 12, 0, 0, 'UTC'), 'task_report', r.id, m, true, 'Receipt', r.id, 1
       FROM public.region r, generate_series(1, 12) m
      WHERE r.org_id <> ALL ($1::uuid[])`,
    [[key("A"), key("B"), key("C")]]
  )
  await client.query("COMMIT")
  await client.query("ANALYZE")
}, 300_000)

afterAll(async () => {
  await client?.end()
  await db.drop()
}, 60_000)

type Claims = { pin?: string; act?: string }

const reportOf = (id: string) => catalog.reports!.find((r) => r.id === id)!
const elementOf = (
  list: readonly { id: string; name: string }[],
  name: string
) => list.find((e) => e.name === name)!.id
const field = (id: string, name: string) => elementOf(reportOf(id).fields, name)

/** Налаштування: період березня, групи й відбори за іменами полів звіту. */
const settingsOf = (
  id: string,
  groups: string[],
  measure: string,
  where?: Filter
): ReportSettings => ({
  variant: reportOf(id).variants[0]!.id,
  period: { from: "2026-03-01", to: "2026-03-31" },
  parts: [
    { rows: nested(...groups.map((name) => ({ field: field(id, name) }))) },
  ],
  measures: [elementOf(reportOf(id).measures, measure)],
  ...(where === undefined ? {} : { filters: [{ where }] }),
})

/** Транзакція звіту: знімок, лише читання, роль запиту, чужий пояс сесії. */
async function inReport<T>(
  user: string,
  { pin, act }: Claims,
  body: () => Promise<T>
): Promise<T> {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
  try {
    await client.query("SET LOCAL TimeZone = 'Asia/Tokyo'")
    await asRole(client, "user", {
      ...actorClaims(key(user)),
      ...(pin === undefined ? {} : { pin: key(pin) }),
      ...(act === undefined ? {} : { act: { sub: key(act) } }),
    })
    return await body()
  } finally {
    await client.query("ROLLBACK")
  }
}

const run: ReadStatementRunner = async ({ text, params }) =>
  (await client.query(text, [...params])).rows

function resolve(id: string, settings: ReportSettings): ResolvedReport {
  const resolved = prepareReport(catalog, "user", { report: id, settings })
  if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
  return resolved
}

/** Числа єдиної частини звіту — списку. */
function numbersOf(
  resolved: ResolvedReport,
  access: ReportAccess,
  moments: ReportMoments,
  send = run
) {
  const part = resolved.parts[0]!
  return reportNumbers(
    catalog,
    reportCrossing(resolved, part, part.rows.chains[0]!, part.cols.chains[0]!),
    access,
    moments,
    new Map(),
    send,
    { part: 0, max: 100 }
  )
}

/** Звіт за першою групою: суми за назвою значення, `total` і охоплені скоупи. */
async function form(
  user: string,
  id: string,
  settings: ReportSettings,
  claims: Claims = {}
) {
  const resolved = resolve(id, settings)
  return inReport(user, claims, async () => {
    const access = await judgeReport(resolved, run)
    if ("error" in access) return access
    const moments = await reportMoments(catalog, resolved, access, run)
    const numbers = await numbersOf(resolved, access, moments)
    if ("error" in numbers) throw new Error(JSON.stringify(numbers.error))
    const sums: Record<string, string> = {}
    for (const { raw, values } of numbers) {
      const [value] = raw.values()
      const [cell] = Object.values(values)
      if (typeof cell !== "string") throw new Error("a value is expected")
      sums[raw.size === 0 ? "total" : nameOf(String(value))] = cell
    }
    return { scopes: access.scopes?.map(nameOf).sort(), sums }
  })
}

const hours = (where?: Filter, groups = ["tenant"]) =>
  settingsOf(HOURS_REPORT_ID, groups, "receipt", where)

/** Тенанти, чиї рухи користувач бачить під самою лише RLS, без звіту. */
const visible = (user: string, claims: Claims = {}) =>
  inReport(user, claims, async () => {
    const { rows } = await client.query<{ org_id: string }>(
      `SELECT DISTINCT org_id FROM public.${HOURS_TABLES.movements}`
    )
    return rows.map((r) => nameOf(r.org_id)).sort()
  })

const refusal = (kind: string, name: string) => ({
  error: { code: "command.forbidden", object: { kind, name } },
})
const NO_USE = refusal("Report", "HoursReport")
const CLOSED = refusal("AccumulationRegister", "TaskHours")

const tenant = (op: "eq" | "ne" | "in", value: unknown): Filter =>
  ({
    attribute: field(HOURS_REPORT_ID, "tenant"),
    op,
    value,
  }) as Filter
const region = (name: string): Filter => ({
  attribute: field(HOURS_REPORT_ID, "key"),
  op: "eq",
  value: key(name),
})

describe("a scoped report over a scoped source", () => {
  it("5: use in A only narrows the numbers to A, whatever else the person reads", async () => {
    expect(await visible("useA")).toEqual(["A", "B"])
    const onlyA = { scopes: ["A"], sums: { A: "11.00", total: "11.00" } }
    expect(await form("useA", HOURS_REPORT_ID, hours())).toEqual(onlyA)
    // Скоуп з `use` у відборі — не відмова, у будь-якому регістрі літер.
    for (const id of [key("A"), key("A").toUpperCase()])
      expect(
        await form("useA", HOURS_REPORT_ID, hours(tenant("eq", id)))
      ).toEqual(onlyA)
  })

  it("5: an `or` of the person does not widen the narrowing", async () => {
    const where: Filter = { or: [region("a1"), region("b1")] }
    expect(await form("both", HOURS_REPORT_ID, hours(where))).toEqual({
      scopes: ["A", "B"],
      sums: { A: "1.00", B: "100.00", total: "101.00" },
    })
    expect(await form("useA", HOURS_REPORT_ID, hours(where))).toEqual({
      scopes: ["A"],
      sums: { A: "1.00", total: "1.00" },
    })
  })

  it("5: a scope without use is one refusal anywhere in the tree, whether or not it exists", async () => {
    // B людина читає без `use`, C — чужий тенант, третього не існує.
    expect(await visible("useA")).toEqual(["A", "B"])
    const { rows } = await client.query(
      "SELECT id FROM public.organization WHERE id = $1",
      [key("C")]
    )
    expect(rows).toHaveLength(1)
    const trees: [string, (scope: string) => Filter][] = [
      ["a leaf", (s) => tenant("eq", s)],
      ["in", (s) => tenant("in", [key("A"), s])],
      ["ne", (s) => tenant("ne", s)],
      ["or", (s) => ({ or: [region("a1"), tenant("eq", s)] })],
      ["not", (s) => ({ not: tenant("eq", s) })],
      [
        "deep",
        (s) => ({
          and: [region("a1"), { not: { or: [region("a2"), tenant("eq", s)] } }],
        }),
      ],
    ]
    const actual: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const [name, tree] of trees)
      for (const [scope, id] of [
        ["readable", key("B")],
        ["foreign", key("C")],
        ["unknown", randomUUID()],
      ] as const) {
        const label = `${name}, ${scope}`
        actual[label] = await form("useA", HOURS_REPORT_ID, hours(tree(id)))
        expected[label] = NO_USE
      }
    expect(actual).toEqual(expected)
  })

  // Мутація: скоупи беруть лише з першої частини.
  it("5: a scope without use in the filters of the second part alone refuses the whole report", async () => {
    const withOwn = (where: Filter): ReportSettings => {
      const settings = hours()
      const [one] = settings.parts
      return { ...settings, parts: [one!, { ...one!, filters: [{ where }] }] }
    }
    // Стан: B читають і без `use`; скоуп із `use` у тому самому місці — згода.
    expect(await visible("useA")).toEqual(["A", "B"])
    expect(
      await form("useA", HOURS_REPORT_ID, withOwn(tenant("eq", key("A"))))
    ).toEqual({ scopes: ["A"], sums: { A: "11.00", total: "11.00" } })
    for (const id of [key("B"), key("C"), randomUUID()])
      for (const where of [
        tenant("eq", id),
        { not: tenant("eq", id) },
        { or: [region("a1"), tenant("in", [key("A"), id])] },
      ])
        expect(await form("useA", HOURS_REPORT_ID, withOwn(where))).toEqual(
          NO_USE
        )
    // Закріплення: другий скоуп людини закрито й тут.
    const inB = withOwn(tenant("eq", key("B")))
    expect(await form("both", HOURS_REPORT_ID, inB)).toMatchObject({
      scopes: ["A", "B"],
    })
    expect(
      await form("both", HOURS_REPORT_ID, inB, { pin: "A", act: "both" })
    ).toEqual(NO_USE)
  })

  // Мутації: суддя бере лише відбори частин; лише поля рядків; лише корінь
  // дерева. Відбір поля читання не звужує, тож названий скоуп видно лише суду.
  it("5: a scope without use in the filters of a field alone refuses the whole report", async () => {
    const inField =
      (side: "rows" | "cols", at: 0 | 1) =>
      (where: Filter): ReportSettings => {
        const own = (level: number) =>
          level === at ? { filters: [{ where }] } : {}
        const tree = [
          {
            field: field(HOURS_REPORT_ID, "tenant"),
            rows: [{ field: field(HOURS_REPORT_ID, "key"), ...own(1) }],
            ...own(0),
          },
        ]
        const settings = hours()
        return {
          ...settings,
          parts: [...settings.parts, { rows: [], ...{ [side]: tree } }],
        }
      }
    expect(await visible("useA")).toEqual(["A", "B"])
    for (const put of [
      inField("rows", 0),
      inField("rows", 1),
      inField("cols", 0),
      inField("cols", 1),
    ]) {
      expect(
        await form("useA", HOURS_REPORT_ID, put(tenant("eq", key("A"))))
      ).toMatchObject({ scopes: ["A"] })
      for (const id of [key("B"), key("C"), randomUUID()])
        for (const where of [
          tenant("eq", id),
          { not: tenant("eq", id) },
          { or: [region("a1"), tenant("in", [key("A"), id])] },
        ])
          expect(await form("useA", HOURS_REPORT_ID, put(where))).toEqual(
            NO_USE
          )
    }
  })

  it("7 (b): read of the register without use is a refusal that names the report", async () => {
    expect(await visible("noUse")).toEqual(["A", "B"])
    expect(await form("noUse", HOURS_REPORT_ID, hours())).toEqual(NO_USE)
  })

  it("7 (a): use without read of the register is a refusal that names the register", async () => {
    expect(await visible("noRead")).toEqual([])
    expect(await form("noRead", HOURS_REPORT_ID, hours())).toEqual(CLOSED)
  })

  it("7: a reader by a dimension forms the report over its rows", async () => {
    expect(
      await form("region", HOURS_REPORT_ID, hours(undefined, ["key"]))
    ).toEqual({ scopes: ["A"], sums: { a1: "1.00", total: "1.00" } })
  })

  it("7a: the covered scopes have both use and read; a filter by the other names the register", async () => {
    expect(await form("readA", HOURS_REPORT_ID, hours())).toEqual({
      scopes: ["A"],
      sums: { A: "11.00", total: "11.00" },
    })
    expect(
      await form("readA", HOURS_REPORT_ID, hours(tenant("eq", key("B"))))
    ).toEqual(CLOSED)
  })

  it("8: a pin narrows the report to its scope and refuses the other", async () => {
    expect(await form("both", HOURS_REPORT_ID, hours())).toEqual({
      scopes: ["A", "B"],
      sums: { A: "11.00", B: "100.00", total: "111.00" },
    })
    const pin = { pin: "A" }
    expect(await form("both", HOURS_REPORT_ID, hours(), pin)).toEqual({
      scopes: ["A"],
      sums: { A: "11.00", total: "11.00" },
    })
    expect(
      await form("both", HOURS_REPORT_ID, hours(tenant("eq", key("B"))), pin)
    ).toEqual(NO_USE)
  })

  it("8: an agent with wider rights of its own gets the numbers of sub", async () => {
    const act = { act: "both" }
    expect(await form("useA", HOURS_REPORT_ID, hours(), act)).toEqual({
      scopes: ["A"],
      sums: { A: "11.00", total: "11.00" },
    })
    expect(await form("noUse", HOURS_REPORT_ID, hours(), act)).toEqual(NO_USE)
  })
})

describe("functions of the same name in the schema of the application", () => {
  /** Тіні з точнішими типами чи раніше в `search_path`, ніж `pg_catalog`. */
  const SHADOWS = [
    [
      "json_build_object(text, uuid[], text, uuid[])",
      "json",
      () => `SELECT '{"use": ["${key("A")}"], "read": ["${key("A")}"]}'::json`,
    ],
    ["to_char(timestamp, text)", "text", () => "SELECT 'shadow'::text"],
    [
      "transaction_timestamp()",
      "timestamptz",
      () => "SELECT '2000-01-01Z'::timestamptz",
    ],
  ] as const

  it("change neither the judgment nor the moments", async () => {
    const resolved = resolve(HOURS_REPORT_ID, hours())
    try {
      for (const [signature, type, body] of SHADOWS) {
        await client.query(
          `CREATE FUNCTION public.${signature} RETURNS ${type} LANGUAGE sql AS $f$ ${body()} $f$`
        )
        await client.query(
          `GRANT EXECUTE ON FUNCTION public.${signature} TO PUBLIC`
        )
      }
      await inReport("noUse", {}, async () => {
        await client.query("SET LOCAL search_path = public, pg_catalog")
        // Спершу: без схеми справді відповідають тіні.
        const { rows } = await client.query(
          `SELECT json_build_object('use', ARRAY[]::uuid[], 'read', ARRAY[]::uuid[])::text LIKE '%${key("A")}%' AS json,
             to_char(now() AT TIME ZONE 'UTC', 'YYYY') AS text,
             transaction_timestamp() = '2000-01-01Z' AS time`
        )
        expect(rows).toEqual([{ json: true, text: "shadow", time: true }])
        expect(await judgeReport(resolved, run)).toEqual(NO_USE)
      })
      await inReport("useA", {}, async () => {
        await client.query("SET LOCAL search_path = public, pg_catalog")
        const access = await judgeReport(resolved, run)
        if ("error" in access) throw new Error("refused")
        const { rows } = await client.query<{ same: boolean }>(
          "SELECT $1::timestamptz = pg_catalog.transaction_timestamp() AS same",
          [access.now]
        )
        expect(rows).toEqual([{ same: true }])
        expect(await reportMoments(catalog, resolved, access, run)).toEqual({
          from: "2026-02-28T22:00:00.000000Z",
          to: "2026-03-31T20:59:59.999999Z",
        })
      })
    } finally {
      for (const [signature] of SHADOWS)
        await client.query(`DROP FUNCTION IF EXISTS public.${signature}`)
    }
  })
})

describe("a source that is not narrowed", () => {
  const views = () => settingsOf(VIEWS_REPORT_ID, ["key"], "closing")
  const platform = () => settingsOf(PLATFORM_REPORT_ID, ["tenant"], "receipt")

  it("7: an unscoped source takes read from another scope or a global role", async () => {
    const open = { scopes: undefined, sums: { home: "7", total: "7" } }
    expect(await form("viewsOtherScope", VIEWS_REPORT_ID, views())).toEqual(
      open
    )
    expect(await form("viewsGlobal", VIEWS_REPORT_ID, views())).toEqual(open)
    expect(await form("viewsNone", VIEWS_REPORT_ID, views())).toEqual(
      refusal("AccumulationRegister", "Views")
    )
  })

  it("7: an unscoped report over a scoped source gives every row the person reads", async () => {
    expect(await form("platform", PLATFORM_REPORT_ID, platform())).toEqual({
      scopes: undefined,
      sums: { A: "11.00", B: "100.00", total: "111.00" },
    })
    expect(
      await form("platformNoRead", PLATFORM_REPORT_ID, platform())
    ).toEqual(CLOSED)
    // `use` скоупленого звіту цього не відкриває.
    expect(await form("both", PLATFORM_REPORT_ID, platform())).toEqual(
      refusal("Report", "PlatformReport")
    )
  })
})

describe("the plan of the numbers", () => {
  it("6: the covered scopes are an index condition of every scan of the register", async () => {
    expect(await visible("useA")).toEqual(["A", "B"])
    const resolved = resolve(
      HOURS_REPORT_ID,
      settingsOf(HOURS_REPORT_ID, ["tenant"], "closing")
    )
    const plan = await inReport("useA", {}, async () => {
      const access = await judgeReport(resolved, run)
      if ("error" in access) throw new Error("refused")
      const moments = await reportMoments(catalog, resolved, access, run)
      const plans: unknown[] = []
      await numbersOf(resolved, access, moments, async (sent, owner) => {
        const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
          `EXPLAIN (FORMAT JSON) ${sent.text}`,
          [...sent.params]
        )
        plans.push(rows[0]!["QUERY PLAN"])
        return run(sent, owner)
      })
      expect(plans).toHaveLength(1)
      return plans[0]
    })
    // Колонка скоупу в `Index Cond` не доказ: її дає й RLS. Доказ — сам масив.
    const covered = `'{${key("A")}}'::uuid[]`
    const arms = Object.values(HOURS_TABLES).flatMap((table) =>
      scansOf(plan, table).flatMap((scan) =>
        scan.arms.length === 0
          ? [`${table}: ${scan.type}`]
          : scan.arms.map(
              (arm) => `${table}: ${arm.condition.includes(covered)}`
            )
      )
    )
    // Гілки двійників: рухи місяця й місяці між краями; залишок на кінець —
    // `totals`, місяці після періоду й рухи до кінця його місяця.
    expect(arms.sort()).toEqual([
      "task_hours: true",
      "task_hours: true",
      "task_hours_totals: true",
      "task_hours_turnovers_month: true",
      "task_hours_turnovers_month: true",
    ])
    expect(planNodes(plan).map((n) => n.type)).not.toContain("Function Scan")
  })
})

describe("the period of a report", () => {
  /** Моменти періоду в поясі `zone` на мить `now`; пояс сесії — інший. */
  const momentsAt = (
    period: ReportSettings["period"],
    zone: string,
    now: string
  ) => {
    const resolved = resolve(HOURS_REPORT_ID, { ...hours(), period })
    return inReport("useA", {}, () =>
      reportMoments({ ...catalog, timezone: zone }, resolved, { now }, run)
    )
  }
  const momentsOf = (from: string | null, to: string | null, zone: string) =>
    momentsAt({ from, to }, zone, "2026-01-01T00:00:00.000000Z")

  it.each([
    // Дати минулі: правила поясів наперед міняються разом із tzdata.
    // 30 березня — 23 години, 26 жовтня — 25.
    ["Europe/Kyiv", "2025-03-30", "2025-03-29T22:00", "2025-03-30T20:59"],
    ["Europe/Kyiv", "2025-10-26", "2025-10-25T21:00", "2025-10-26T21:59"],
    // Північ зникає: доба починається о 01:00.
    ["Africa/Cairo", "2025-04-25", "2025-04-24T22:00", "2025-04-25T20:59"],
    // Північ повторюється: доба починається з першої, а попередня нею й
    // закінчується.
    ["America/Havana", "2020-11-01", "2020-11-01T04:00", "2020-11-02T04:59"],
    ["America/Havana", "2020-10-31", "2020-10-31T04:00", "2020-11-01T03:59"],
    // Стрибок уперед закінчується північчю: доба починається з неї, а
    // попередня має 23 години.
    ["America/Nuuk", "2024-03-31", "2024-03-31T01:00", "2024-04-01T00:59"],
    ["America/Nuuk", "2024-03-30", "2024-03-30T02:00", "2024-03-31T00:59"],
    ["UTC", "2026-01-01", "2026-01-01T00:00", "2026-01-01T23:59"],
  ])("%s %s is its first instant to its last microsecond", async (...row) => {
    const [zone, date, from, to] = row
    expect(await momentsOf(date, date, zone)).toEqual({
      from: `${from}:00.000000Z`,
      to: `${to}:59.999999Z`,
    })
  })

  // Обидві миті — за пів години після київської півночі, коли в UTC ще вчора, а
  // «вчора» — день переходу часу: 23 години навесні, 25 восени.
  it.each([
    [
      "2025-03-30T21:30:00.000000Z",
      {
        today: ["2025-03-30T21:00", "2025-03-31T20:59"],
        yesterday: ["2025-03-29T22:00", "2025-03-30T20:59"],
        thisMonth: ["2025-02-28T22:00", "2025-03-31T20:59"],
        previousMonth: ["2025-01-31T22:00", "2025-02-28T21:59"],
        thisQuarter: ["2024-12-31T22:00", "2025-03-31T20:59"],
        previousQuarter: ["2024-09-30T21:00", "2024-12-31T21:59"],
        thisYear: ["2024-12-31T22:00", "2025-12-31T21:59"],
        previousYear: ["2023-12-31T22:00", "2024-12-31T21:59"],
      },
    ],
    [
      "2025-10-26T22:30:00.000000Z",
      {
        today: ["2025-10-26T22:00", "2025-10-27T21:59"],
        yesterday: ["2025-10-25T21:00", "2025-10-26T21:59"],
        thisMonth: ["2025-09-30T21:00", "2025-10-31T21:59"],
        previousMonth: ["2025-08-31T21:00", "2025-09-30T20:59"],
        thisQuarter: ["2025-09-30T21:00", "2025-12-31T21:59"],
        previousQuarter: ["2025-06-30T21:00", "2025-09-30T20:59"],
        thisYear: ["2024-12-31T22:00", "2025-12-31T21:59"],
        previousYear: ["2023-12-31T22:00", "2024-12-31T21:59"],
      },
    ],
  ] satisfies [string, Record<NamedPeriod, [string, string]>][])(
    "every named period at %s is counted from that moment in the project zone",
    async (now, expected) => {
      const actual: Record<string, unknown> = {}
      for (const named of NAMED_PERIODS) {
        const { from, to } = await momentsAt({ named }, "Europe/Kyiv", now)
        actual[named] = [from, to]
      }
      expect(actual).toEqual(
        Object.fromEntries(
          Object.entries(expected).map(([named, [from, to]]) => [
            named,
            [`${from}:00.000000Z`, `${to}:59.999999Z`],
          ])
        )
      )
    }
  )

  it("an open bound stays open", async () => {
    expect(await momentsOf(null, null, "Europe/Kyiv")).toEqual({
      from: null,
      to: null,
    })
  })

  it("the judgment gives the time of the transaction", async () => {
    const resolved = resolve(HOURS_REPORT_ID, hours())
    await inReport("useA", {}, async () => {
      const access = await judgeReport(resolved, run)
      if ("error" in access) throw new Error("refused")
      const { rows } = await client.query<{ same: boolean }>(
        "SELECT $1::timestamptz = transaction_timestamp() AS same",
        [access.now]
      )
      expect(rows).toEqual([{ same: true }])
    })
  })
})
