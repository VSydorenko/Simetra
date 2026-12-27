import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { ObjectModule, Operation, ServerReadQuery } from "simetra/model"
import {
  createAgentCore,
  createAgentToolCatalog,
  fromPgPool,
  type AgentRegisterDescription,
  type CommandRuntime,
} from "simetra/server"
import {
  ORG_MEMBER_ROLE_ID,
  ROLE_FILE,
  TASK_WRITER_ID,
  grant,
  objects,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { REPORT_WRITER_ID } from "../../../simetra/src/compiler/__tests__/fixtures/posting-k3"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { signUp } from "../../../simetra/test/support"
import {
  commandRefusal,
  seedMember,
  seedRuntimeActor,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
import {
  heldLogin,
  heldTarget,
  objectOf,
  runtime,
  type Env,
} from "./tenant-creation.support"
import {
  REGION_READER_ID,
  hookRead,
  postingRuntimeFiles,
  wireRead,
} from "./posting-runtime.support"

/**
 * Серверне читання регістра наскрізь (`docs/architecture/registers.md`
 * «Серверне читання»): джерела `TaskHours` — рухи й віртуальні таблиці — під
 * RLS користувача трьома дверима (`runtime.read`, пакет читання дроту,
 * `ctx.read`) і агентом. DB, бо вердикт виносять політики таблиць регістра,
 * функції віртуальних таблиць під роллю того, хто кличе, і `statement_timeout`.
 * Кожен кейс бере власні регіони, тож залишки кейсів не змішуються; оракул —
 * пряма сума рухів власником, а не функція.
 */

const REPORT = { kind: "Document", name: "TaskReport" } as const
const HOURS = { kind: "AccumulationRegister", name: "TaskHours" } as const
const HOURS_REGION_READER_ID = uuid(9897)

/** Читач `TaskHours` лише з обсягом виміру `region` (членство в регіоні). */
const regionReaderFile = () =>
  JSON.stringify(
    role(
      HOURS_REGION_READER_ID,
      "HoursRegionReader",
      { scopeKind: "org" },
      {
        grants: [
          grant(objects(["AccumulationRegister", "TaskHours"]), ["read"], {
            dimension: "region",
          }),
        ],
      }
    )
  )

const TOTAL = { kind: "AccumulationRegister", name: "Total" } as const
const TALLY = { kind: "Document", name: "Tally" } as const
const TALLY_USER_ID = uuid(9972)

/**
 * Регістр залишків без скоупу й вимірів з одним ресурсом: віртуальна таблиця
 * `balance` з порожнім ключем — функція `RETURNS TABLE` з однією колонкою,
 * яку Postgres для `to_jsonb` вважає скалярною. Реєстратор — нескоуплений
 * документ `Tally`; глобальна роль `TallyUser` його пише й читає регістр.
 */
const totalFiles = (): Record<string, unknown> => ({
  "accumulation-registers/Total/Total.meta.json": {
    id: uuid(9970),
    kind: "AccumulationRegister",
    name: "Total",
    physicalName: "total",
    kindLabel: "total",
    scope: "none",
    registerType: "Balance",
    recorderTypes: [TALLY],
    resources: [
      {
        id: uuid(9973),
        name: "qty",
        physicalName: "qty",
        type: "Numeric",
        precision: 15,
        scale: 3,
      },
    ],
  },
  "documents/Tally/Tally.meta.json": {
    id: uuid(9971),
    kind: "Document",
    name: "Tally",
    physicalName: "tally",
    kindLabel: "tally",
    scope: "none",
    numbering: { autonumber: false },
    registerMovements: [TOTAL],
    posting: {
      movements: [
        {
          register: TOTAL,
          source: "document",
          movementType: "Receipt",
          fields: { qty: "1.5" },
        },
      ],
    },
  },
  [ROLE_FILE("TallyUser")]: role(TALLY_USER_ID, "TallyUser", "global", {
    grants: [
      grant(
        objects(["Document", "Tally"]),
        ["read", "create", "update", "post"],
        "any"
      ),
      grant(objects(["AccumulationRegister", "Total"]), ["read"], "any"),
    ],
  }),
})

const TURNOVER = { kind: "AccumulationRegister", name: "TaskTurnover" } as const
const TURNOVER_READER_ID = uuid(9974)

/** Читач оборотного `TaskTurnover` тенанта (джерело `turnovers`). */
const turnoverReaderFile = () =>
  JSON.stringify(
    role(
      TURNOVER_READER_ID,
      "TurnoverReader",
      { scopeKind: "org" },
      {
        grants: [
          grant(
            objects(["AccumulationRegister", "TaskTurnover"]),
            ["read"],
            "any"
          ),
        ],
      }
    )
  )

async function files(): Promise<Map<string, string>> {
  const out = await postingRuntimeFiles()
  out.set(ROLE_FILE("HoursRegionReader"), regionReaderFile())
  out.set(ROLE_FILE("TurnoverReader"), turnoverReaderFile())
  for (const [path, content] of Object.entries(totalFiles()))
    out.set(path, JSON.stringify(content))
  return out
}

/**
 * Актори тенанта `org`: `w` проводить звіти, `full` читає регістр повністю
 * (`OrgMember`), `narrow` — лише регіони свого членства й пише звіти (для
 * `ctx.read`); `foreign` — повний читач іншого тенанта.
 */
const target = heldTarget(
  files,
  async (owner) => {
    const w = await seedRuntimeActor(owner, [
      REPORT_WRITER_ID,
      TASK_WRITER_ID,
      REGION_READER_ID,
    ])
    const full = await seedMember(
      owner,
      [w.org],
      [ORG_MEMBER_ROLE_ID, TURNOVER_READER_ID]
    )
    const narrow = await seedMember(
      owner,
      [w.org],
      [HOURS_REGION_READER_ID, REPORT_WRITER_ID]
    )
    const foreign = await seedRuntimeActor(owner, [
      ORG_MEMBER_ROLE_ID,
      TURNOVER_READER_ID,
    ])
    let tally = ""
    await seedUnderMaintenance(owner, async () => {
      tally = await signUp(owner)
      await owner.query(
        "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
        [randomUUID(), tally, TALLY_USER_ID]
      )
    })
    return {
      tally,
      w: w.user,
      org: w.org,
      full: full.user,
      narrow: narrow.user,
      narrowMember: narrow.members[0]!,
      foreign: foreign.user,
    }
  },
  ["rights.scope-kind-unread"]
)
let url = ""
const login = heldLogin(() => url, "register_read")
let env: Env
let rt: CommandRuntime

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  rt = await runtime(env, fromPgPool(env.direct))
}, 120_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

type Actor = "w" | "full" | "narrow" | "foreign" | "tally"
const as = (name: Actor) => sessionOf(env.users[name]!)

// --- дані кейсу ------------------------------------------------------------

/** Регіон тенанта; `narrow` — член лише регіонів, названих у `visible`. */
async function regions(visible: number, hidden: number) {
  const make = async (count: number) => {
    const ids: string[] = []
    for (let i = 0; i < count; i++) {
      const id = randomUUID()
      await env.owner.query(
        "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
        [id, env.users.org]
      )
      ids.push(id)
    }
    return ids
  }
  const shown = await make(visible)
  const others = await make(hidden)
  await seedUnderMaintenance(env.owner, async () => {
    for (const region of shown)
      await env.owner.query(
        "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
        [env.users.org, env.users.narrowMember, region]
      )
  })
  return { shown, others }
}

const lineKey = () =>
  objectOf(env, REPORT).tabularSections.find((s) => s.name === "lines")!.keyName
const versionName = () => objectOf(env, REPORT).versionName

/** Проведений від імені `w` звіт з рядками (регіон, години) на дату `date`. */
async function posted(
  date: string,
  lines: readonly [region: string, spent: string][]
): Promise<string> {
  const id = randomUUID()
  const created = await rt.run(as("w"), {
    action: "create",
    object: REPORT,
    id,
    values: { org: env.users.org, date },
    tabularSections: {
      lines: lines.map(([region, spent]) => ({
        [lineKey()]: randomUUID(),
        spent,
        region,
      })),
    },
  } as Operation)
  await rt.run(as("w"), {
    action: "post",
    object: REPORT,
    id,
    expectedVersion: created.operations[0]!.row![versionName()] as number,
  } as Operation)
  return id
}

interface Movement {
  period: string
  recorder: string
  region: string
  hours: string
  receipt: boolean
  active: boolean
}

/** Рухи регіонів кейсу — власником, повз RLS: вхід оракула. */
async function movementsOf(regionIds: readonly string[]): Promise<Movement[]> {
  const { rows } = await env.owner.query<Movement>(
    `SELECT period::text AS period, recorder_id AS recorder, region_id AS region,
            hours::text AS hours, movement_type = 'Receipt' AS receipt, active
       FROM public.task_hours WHERE region_id = ANY($1::uuid[])`,
    [regionIds]
  )
  return rows
}

const inRegions = (regionIds: readonly string[]) => ({
  attribute: "region",
  op: "in" as const,
  value: [...regionIds],
})
const sortedRegions = (rows: readonly Record<string, unknown>[]) =>
  rows.map((r) => r.region as string).sort()
const unique = (values: readonly string[]) => [...new Set(values)].sort()

/**
 * Кожне джерело залишкового `TaskHours`: рухи й кожна його віртуальна таблиця
 * без меж (`turnovers` дає лише оборотний регістр).
 */
const sources = (): [string, unknown][] => [
  ["movements", "movements"],
  ["balance", { virtualTable: "balance" }],
  [
    "balanceAndTurnovers",
    { virtualTable: "balanceAndTurnovers", from: null, to: null },
  ],
  [
    "turnoversByPeriod",
    {
      virtualTable: "turnoversByPeriod",
      from: null,
      to: null,
      periodicity: "month",
    },
  ],
]
type Page = Extract<ServerReadQuery, { register: unknown; limit: number }>
type Count = Extract<ServerReadQuery, { register: unknown; count: true }>
const page = (source: unknown, where: object) =>
  ({ register: HOURS, source, where, limit: 200 }) as Page
const count = (source: unknown, where: object) =>
  ({ register: HOURS, source, where, count: true }) as Count

// --- RLS ---------------------------------------------------------------------

describe("register read under the user's RLS", () => {
  // Мутації: оператор регістра до перемикання ролі `readSetupStatement`
  // (роль входу); `ctx.read` регістра без claims.
  let shown: string[]
  let all: string[]
  beforeAll(async () => {
    const r = await regions(1, 1)
    shown = r.shown
    all = [...r.shown, ...r.others]
    await posted("2026-02-01T10:00:00+00:00", [
      [r.shown[0]!, "2"],
      [r.others[0]!, "3"],
    ])
    await posted("2026-03-01T10:00:00+00:00", [
      [r.shown[0]!, "5"],
      [r.others[0]!, "7"],
    ])
  }, 60_000)

  it("runtime.read: a reader of one dimension value sees only its rows in every source; the count counts only them", async () => {
    for (const [label, source] of sources()) {
      const narrow = await rt.read(as("narrow"), page(source, inRegions(all)))
      expect(unique(sortedRegions(narrow.rows)), label).toEqual(shown)
      const full = await rt.read(as("full"), page(source, inRegions(all)))
      expect(unique(sortedRegions(full.rows)), label).toEqual(unique(all))
      const n = await rt.read(as("narrow"), count(source, inRegions(all)))
      expect(n, label).toEqual({ count: narrow.rows.length })
    }
    // Рухи: два документи по рядку на видимий регіон.
    expect(
      (await rt.read(as("narrow"), page("movements", inRegions(all)))).rows
    ).toHaveLength(2)
  })

  // Клієнт прибирає результат регістра за зміною `rightsVersion`: втрата
  // значення виміру без зміни гранту мусить її змінити, інакше рядок, якого
  // RLS уже не дає, лишився б на екрані.
  it("a lost dimension value takes the row away and changes only the values and the version of the rights snapshot", async () => {
    const r = await regions(1, 0)
    await posted("2026-04-01T10:00:00+00:00", [[r.shown[0]!, "4"]])
    const read = async () =>
      (await rt.read(as("narrow"), page("movements", inRegions(r.shown)))).rows
    const before = await rt.rightsSnapshot(as("narrow"))
    expect(await read()).toHaveLength(1)
    await seedUnderMaintenance(env.owner, async () => {
      await env.owner.query(
        "DELETE FROM public.member_region WHERE member_id = $1 AND region_id = $2",
        [env.users.narrowMember, r.shown[0]]
      )
    })
    const after = await rt.rightsSnapshot(as("narrow"))
    expect(await read()).toEqual([])
    expect(after.rightsVersion).not.toBe(before.rightsVersion)
    const { dimensionValues: had, ...rest } = before.snapshot!
    const { dimensionValues: has, ...same } = after.snapshot!
    expect(same).toEqual(rest)
    expect(JSON.stringify(had)).toContain(r.shown[0])
    expect(JSON.stringify(has)).not.toContain(r.shown[0])
  })

  it("runtime.read: a reader of another tenant reads zero rows from every source", async () => {
    for (const [label, source] of sources()) {
      expect(
        await rt.read(as("foreign"), page(source, inRegions(all))),
        label
      ).toEqual({ rows: [] })
      expect(
        await rt.read(as("foreign"), count(source, inRegions(all))),
        label
      ).toEqual({ count: 0 })
    }
  })

  it("the wire read batch: the same rows by physical columns", async () => {
    const items = await wireRead(
      env,
      rt,
      as("narrow"),
      sources().map(([, source]) => page(source, inRegions(all)))
    )
    expect(items).toHaveLength(sources().length)
    for (const [i, item] of items.entries()) {
      expect(item.ok, sources()[i]![0]).toBe(true)
      const { rows } = item.value as { rows: Record<string, unknown>[] }
      expect(
        unique(rows.map((r) => r.region_id as string)),
        sources()[i]![0]
      ).toEqual(shown)
    }
  })

  it("ctx.read in a hook (the command role with the user's claims): only the rows of the dimension value", async () => {
    const seen = (await hookRead(
      env,
      as("narrow"),
      env.users.org!,
      sources().map(([, source]) => page(source, inRegions(all)))
    )) as { rows: Record<string, unknown>[] }[]
    expect(seen).toHaveLength(sources().length)
    for (const { rows } of seen)
      expect(unique(sortedRegions(rows))).toEqual(shown)
  })

  // `turnovers` дає лише оборотний регістр: `TaskTurnover` без виміру
  // доступу, тож межа тут — тенант; читач чужого тенанта має той самий грант.
  it("turnovers of TaskTurnover: the reader of the tenant reads its sum, a reader of another tenant reads zero rows", async () => {
    const source = { virtualTable: "turnovers", from: null, to: null }
    const read = await rt.read(as("full"), {
      register: TURNOVER,
      source,
      limit: 200,
    } as Page)
    const { rows } = await env.owner.query<{ hours: string }>(
      "SELECT sum(hours)::text AS hours FROM public.task_turnover WHERE org_id = $1 AND active",
      [env.users.org]
    )
    expect(read.rows).toEqual([expect.objectContaining({ org: env.users.org })])
    expect(Number(read.rows[0]!.hours)).toBe(Number(rows[0]!.hours))
    expect(
      await rt.read(as("foreign"), {
        register: TURNOVER,
        source,
        limit: 200,
      } as Page)
    ).toEqual({ rows: [] })
  })

  // Межі оборотів агент називає сам: `describe` дає `source` і `parameters`
  // окремо, а запит без межі — відмова, що веде до параметра.
  it("the agent reads turnovers by describe: source with its parameters gives the sum, without `from` the refusal names it", async () => {
    const tools = createAgentToolCatalog({ runtime: rt })
    const call = async (name: string, input: unknown) =>
      (await tools.call(as("full"), name, input)) as {
        data?: unknown
        code?: string
        path?: string
      }
    const { data } = await call("describe", { register: TURNOVER })
    const { register, fields, sources } = data as AgentRegisterDescription
    const { source, parameters } = sources.find(
      (s) =>
        typeof s.source !== "string" && s.source.virtualTable === "turnovers"
    )!
    const resource = fields.find((f) => f.role === "resource")!.name
    const turnovers = (names: readonly string[]) =>
      call("read", {
        query: {
          register,
          source: {
            ...(source as object),
            ...Object.fromEntries(names.map((name) => [name, null])),
          },
          limit: 200,
        },
      })
    const { rows } = await env.owner.query<{ hours: string }>(
      "SELECT sum(hours)::text AS hours FROM public.task_turnover WHERE org_id = $1 AND active",
      [env.users.org]
    )
    expect(Number(rows[0]!.hours)).toBeGreaterThan(0)
    const read = (await turnovers(parameters)).data as {
      rows: Record<string, unknown>[]
    }
    expect(read.rows.map((row) => Number(row[resource]))).toEqual([
      Number(rows[0]!.hours),
    ])
    const refused = await turnovers(parameters.filter((p) => p !== "from"))
    expect(refused).toMatchObject({
      code: "catalog.invalid-input",
      path: "query.source.from",
    })
  })

  // Мутації: `describe` без регістрів; ключ джерела колонками бази. Назви
  // запиту — лише з `describe`; ключ опису судить база: умова за ним лишає
  // рівно той рядок, з якого взято значення.
  it("the agent read: every source by the names of describe, under the user's rights", async () => {
    const core = createAgentCore({ runtime: rt })
    const { registers } = core.describe()
    expect(registers).toContainEqual({ register: HOURS })
    const {
      register,
      fields,
      sources: described,
    } = core.describe({
      register: HOURS,
    })
    const dimension = fields.find((f) => f.role === "dimension")!.name
    expect(described.map((s) => s.source)).toEqual([
      "movements",
      { virtualTable: "balance" },
      { virtualTable: "balanceAndTurnovers" },
      { virtualTable: "turnoversByPeriod" },
    ])
    // Обов'язкові лише межі періоду (`null` — відкрита) й періодичність; за
    // місяцем реєстратор у ключі порожній.
    const required: Record<string, string | null> = {
      from: null,
      to: null,
      periodicity: "month",
    }
    for (const { source, parameters, key } of described) {
      const read = async (where: object) =>
        (
          (await core.read(as("narrow"), {
            register,
            source:
              typeof source === "string"
                ? source
                : {
                    ...source,
                    ...Object.fromEntries(
                      parameters
                        .filter((p) => p in required)
                        .map((p) => [p, required[p]])
                    ),
                  },
            where,
            limit: 200,
          } as Page)) as { rows: Record<string, unknown>[] }
        ).rows
      const label = JSON.stringify(source)
      const rows = await read({ attribute: dimension, op: "in", value: all })
      expect(unique(rows.map((r) => r[dimension] as string)), label).toEqual(
        shown
      )
      expect(key.length, label).toBeGreaterThan(0)
      expect(
        await read({
          // Порожній вимір ключа судить `isNull`: `eq` з `null` — відмова.
          and: key.map((attribute) =>
            rows[0]![attribute] === null
              ? { attribute, op: "isNull" }
              : { attribute, op: "eq", value: rows[0]![attribute] }
          ),
        }),
        label
      ).toEqual([rows[0]])
    }
  })
})

// --- форми джерел ---------------------------------------------------------------

describe("register read: sources", () => {
  // Мутація: фільтр без умови за міткою пари реєстратора.
  it("eq on the recorder pair reads the movements of one document", async () => {
    const r = await regions(2, 0)
    const first = await posted("2026-05-01T10:00:00+00:00", [
      [r.shown[0]!, "1"],
      [r.shown[1]!, "2"],
    ])
    await posted("2026-05-02T10:00:00+00:00", [[r.shown[0]!, "4"]])
    const read = await rt.read(as("full"), {
      register: HOURS,
      source: "movements",
      where: {
        attribute: "recorder",
        op: "eq",
        value: { type: "Document.TaskReport", id: first },
      },
      // Проти типового порядку ключа (номер рядка за зростанням).
      orderBy: [{ attribute: "hours", direction: "desc" }],
      limit: 200,
    })
    expect(read.rows.map((r) => r.recorder)).toEqual([
      { type: "Document.TaskReport", id: first },
      { type: "Document.TaskReport", id: first },
    ])
    expect(read.rows.map((r) => r.lineNumber)).toEqual([2, 1])
    expect(read.rows.map((row) => row.region)).toEqual([r.shown[1], r.shown[0]])
  })

  // Мутація: `period` описано полем рухів (`timestamptz`) — декодер відмовляє.
  it("turnoversByPeriod groups and sorts by the period, a date, and by the recorder", async () => {
    const r = await regions(1, 0)
    const [region] = r.shown as [string]
    const first = await posted("2027-01-10T10:00:00+00:00", [
      [region, "1"],
      [region, "2"],
    ])
    const second = await posted("2027-01-20T10:00:00+00:00", [[region, "4"]])
    const third = await posted("2027-03-05T10:00:00+00:00", [[region, "8"]])
    const recorder = (id: string) => ({ type: "Document.TaskReport", id })
    const source = (periodicity: string) => ({
      virtualTable: "turnoversByPeriod",
      from: "2027-01-01T00:00:00Z",
      to: "2027-12-31T00:00:00Z",
      periodicity,
    })
    const read = async (query: object) =>
      (
        (await rt.read(as("full"), {
          register: HOURS,
          where: inRegions(r.shown),
          ...query,
        } as Page)) as { rows: Record<string, unknown>[] }
      ).rows
    const cell = (row: Record<string, unknown>) => [
      row.period,
      row.recorder,
      row.recorderMoment,
      Number(row.hoursReceipt),
      Number(row.hoursExpense),
    ]
    const at = (iso: string) => expect.stringContaining(iso)
    expect(
      (
        await read({
          source: source("recorder"),
          orderBy: [{ attribute: "period", direction: "desc" }],
          limit: 200,
        })
      ).map(cell)
    ).toEqual([
      ["2027-03-05", recorder(third), at("2027-03-05"), 8, 0],
      ["2027-01-20", recorder(second), at("2027-01-20"), 4, 0],
      ["2027-01-10", recorder(first), at("2027-01-10"), 3, 0],
    ])
    expect(
      (await read({ source: source("quarter"), limit: 200 })).map(cell)
    ).toEqual([["2027-01-01", null, null, 15, 0]])
    // Відбір за датою періоду й порядок за ключем: без `orderBy` — за періодом.
    expect(
      (
        await read({
          source: source("month"),
          where: {
            and: [
              inRegions(r.shown),
              { attribute: "period", op: "lte", value: "2027-03-01" },
            ],
          },
          limit: 200,
        })
      ).map(cell)
    ).toEqual([
      ["2027-01-01", null, null, 7, 0],
      ["2027-03-01", null, null, 8, 0],
    ])
    const { groups } = (await rt.read(as("full"), {
      register: HOURS,
      source: source("recorder"),
      where: inRegions(r.shown),
      groupBy: [{ attribute: "period" }, { attribute: "recorder" }],
      sum: ["hoursReceipt"],
    } as never)) as unknown as {
      groups: {
        key: Record<string, unknown>
        sum: Record<string, unknown>
      }[]
    }
    expect(
      groups
        .map((g) => [g.key.period, g.key.recorder, Number(g.sum.hoursReceipt)])
        .sort()
    ).toEqual([
      ["2027-01-10", recorder(first), 3],
      ["2027-01-20", recorder(second), 4],
      ["2027-03-05", recorder(third), 8],
    ])
  })

  // Мутація: `p_inclusive` не передається (зв'язаний `NULL` замість значення).
  it.each([false, true])(
    "balance at a moment with a recorder, inclusive %s: the oracle sum of the movements",
    async (inclusive) => {
      const r = await regions(2, 0)
      const at = "2026-06-10T12:00:00+00:00"
      await posted("2026-06-01T10:00:00+00:00", [
        [r.shown[0]!, "1.25"],
        [r.shown[1]!, "2"],
      ])
      const bound = await posted(at, [
        [r.shown[0]!, "10"],
        [r.shown[1]!, "20"],
      ])
      // Рух після моменту не входить ні в яку межу.
      await posted("2026-06-20T10:00:00+00:00", [[r.shown[0]!, "100"]])
      const read = await rt.read(as("full"), {
        register: HOURS,
        source: {
          virtualTable: "balance",
          at,
          recorder: { object: REPORT, id: bound },
          inclusive,
        },
        where: inRegions(r.shown),
        // `UUID` не сортується; ключ джерела веде рядки за регіоном і так.
        limit: 200,
      })
      const movements = await movementsOf(r.shown)
      const instant = Date.parse(at)
      // Кортеж `(period, recorder_type, recorder_id)` межі: усі рухи кейсу —
      // одного виду документа, тож за моменту `at` межує лише id.
      const before = (m: Movement) => {
        const t = Date.parse(m.period)
        if (t !== instant) return t < instant
        return inclusive ? m.recorder <= bound : m.recorder < bound
      }
      const oracle = [...r.shown].sort().map((region) => {
        const sum = movements
          .filter((m) => m.active && m.region === region && before(m))
          .reduce(
            (s, m) =>
              s + (m.receipt ? 1 : -1) * Math.round(Number(m.hours) * 100),
            0
          )
        return { region, hours: (sum / 100).toFixed(2) }
      })
      expect(
        read.rows.map((row) => ({
          region: row.region,
          hours: Number(row.hours).toFixed(2),
        }))
      ).toEqual(oracle)
    }
  )

  it("statement_timeout of a register read is command.timeout", async () => {
    const pool = new pg.Pool({ connectionString: env.login, max: 1 })
    const holder = new pg.Client({ connectionString: env.url })
    await holder.connect()
    try {
      const timed = await runtime(env, fromPgPool(pool), {
        readStatementTimeoutMs: 250,
      })
      const query = page("movements", { attribute: "region", op: "isNull" })
      await holder.query("BEGIN")
      await holder.query(
        "LOCK TABLE public.task_hours IN ACCESS EXCLUSIVE MODE"
      )
      try {
        const started = performance.now()
        expect(await commandRefusal(timed.read(as("full"), query))).toEqual({
          code: "command.timeout",
        })
        // Межа оператора (250 мс), а не стеля транзакції читання: без
        // `statement_timeout` на операторі регістра відмова прийшла б лише
        // від неї, на порядок пізніше.
        expect(performance.now() - started).toBeLessThan(5_000)
      } finally {
        await holder.query("ROLLBACK")
      }
      expect(await timed.read(as("full"), query)).toEqual({
        rows: expect.any(Array),
      })
    } finally {
      await holder.end()
      await pool.end()
    }
  })
})

// --- порожній ключ і один ресурс ----------------------------------------------

describe("register read: a virtual table with an empty key and one resource", () => {
  // Мутація: `to_jsonb(t)` у `sourceRowProjection` — рядок функції з однією
  // колонкою стає скаляром, і суворий декодер відмовляє (`command.internal`).
  const balance = { virtualTable: "balance" } as const
  /** Залишок `Total` за оракулом: пряма сума рухів власником. */
  const oracle = async () => {
    const { rows } = await env.owner.query<{ qty: string }>(
      `SELECT coalesce(sum(CASE WHEN movement_type = 'Receipt' THEN qty ELSE -qty END)
         FILTER (WHERE active), 0)::text AS qty FROM public.total`
    )
    return Number(rows[0]!.qty)
  }
  /** Проведений документ `Tally`; `posting` — подія проведення. */
  async function postTally(modules: Record<string, ObjectModule<object>> = {}) {
    const run = await runtime(env, fromPgPool(env.direct), {
      objectModules: modules,
    })
    const id = randomUUID()
    const created = await run.run(as("tally"), {
      action: "create",
      object: TALLY,
      id,
      values: { date: "2026-07-01T10:00:00+00:00" },
    } as Operation)
    await run.run(as("tally"), {
      action: "post",
      object: TALLY,
      id,
      expectedVersion: created.operations[0]!.row![
        objectOf(env, TALLY).versionName
      ] as number,
    } as Operation)
  }

  it("the server read of the register: one row with the one column", async () => {
    await postTally()
    const read = await rt.read(as("tally"), {
      register: TOTAL,
      source: balance,
      limit: 10,
    })
    expect(read.rows).toHaveLength(1)
    expect(Object.keys(read.rows[0]!)).toEqual(["qty"])
    expect(Number(read.rows[0]!.qty)).toBe(await oracle())
  })

  it("ctx.balances in posting (balance_check): the same row, the same decoder", async () => {
    const seen: Record<string, unknown>[][] = []
    await postTally({
      "Document.Tally": {
        async posting({ ctx }) {
          seen.push(await ctx.balances("Total", { at: "current" }))
        },
      },
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toHaveLength(1)
    expect(Object.keys(seen[0]![0]!)).toEqual(["qty"])
    expect(Number(seen[0]![0]!.qty)).toBe(await oracle())
  })
})
