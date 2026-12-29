import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  CommandFailure,
  catalogIndex,
  readResultFromWire,
  type Filter,
  type ObjectModule,
  type Operation,
  type ReadGroups,
  type ServerReadQuery,
  type SessionClaims,
} from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import {
  executeLevels,
  prepareRegisterLevels,
  type RegisterLevelsQuery,
} from "../../../simetra/src/server/read"
import { asRole } from "../../../simetra/test/db/connection"
import { wireRead } from "./posting-runtime.support"
import { seedMember, sessionOf } from "./support/db"
import {
  heldLogin,
  objectOf,
  runtime,
  type Env,
} from "./tenant-creation.support"
import {
  DEAL,
  DEAL_OWN_READER_ID,
  DEAL_READER_ID,
  PROBE,
  SHIPMENT,
  SHIPMENT_WRITER_ID,
  SHIPPED,
  SHIPPED_READER_ID,
  SHIPPED_REGION_READER_ID,
  heldGroupsTarget,
  insertRow,
  newOrganization,
} from "./read-groups.support"

/**
 * Форма груп читання наскрізь (`docs/superpowers/specs/
 * 2026-12-21-read-grouping-design.md` §5.6, кейси 1–7). DB, бо які рядки
 * рахує група, вирішують політики RLS, а значення сум і рівність ключів —
 * агрегати й типи Postgres. Засів — власником, рахує рантайм під роллю входу.
 * Кожен кейс має власних тенантів і користувачів, тож фільтра-мітки кейсу
 * запит не несе: він сховав би пропущений `where`.
 */

const target = heldGroupsTarget()
let url = ""
const login = heldLogin(() => url, "read_groups")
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

type GroupsQuery = Extract<ServerReadQuery, { groupBy: unknown }>
type Group = ReadGroups["groups"][number]

/** Порядку груп сервер не обіцяє, тож набори звіряються впорядкованими. */
const sorted = (groups: readonly Group[]) =>
  [...groups].sort((a, b) =>
    JSON.stringify(a.key) < JSON.stringify(b.key) ? -1 : 1
  )
const groupsOf = async (session: SessionClaims, query: GroupsQuery) =>
  sorted((await rt.read(session, query)).groups)

const deal = (values: Record<string, string | number | null>) =>
  insertRow(env.owner, "deal", values)
const by = (...names: string[]) => names.map((attribute) => ({ attribute }))

/** Групи пакетом читання дроту, декодовані так, як їх декодує клієнт. */
async function wireGroups(session: SessionClaims, query: GroupsQuery) {
  const index = catalogIndex(env.catalog.objects, env.catalog.registers)
  const items = await wireRead(env, rt, session, [query])
  expect(items.map((item) => item.ok)).toEqual([true])
  const result = readResultFromWire(index, query, items[0]!.value)
  return sorted((result as ReadGroups).groups)
}

/** Групи `ctx.read` у хуку запису `Probe` в тенант `org`. */
async function hookGroups(
  session: SessionClaims,
  org: string,
  query: GroupsQuery
) {
  const seen: Group[][] = []
  const objectModules: Record<string, ObjectModule<object>> = {
    "Catalog.Probe": {
      async onWrite({ ctx }) {
        seen.push(sorted((await ctx.read(query)).groups))
      },
    },
  }
  const hooked = await runtime(env, fromPgPool(env.direct), { objectModules })
  await hooked.run(session, {
    action: "create",
    object: PROBE,
    id: randomUUID(),
    values: { description: "Probe", org },
  } as Operation)
  expect(seen).toHaveLength(1)
  return seen[0]
}

describe("read groups over an object", () => {
  // Мутації: RLS таблиці `deal` вимкнено; сесія без `pin`.
  it("1: a hidden row changes no count, no sum and no set of groups, through every door", async () => {
    const a = await newOrganization(env.owner)
    const b = await newOrganization(env.owner)
    const own = await seedMember(env.owner, [a], [DEAL_OWN_READER_ID])
    const two = await seedMember(env.owner, [a, b], [DEAL_READER_ID])
    const mine = { org_id: a, owner_id: own.members[0]! }
    const others = { org_id: a, owner_id: two.members[0]! }
    const foreign = { org_id: b, owner_id: two.members[1]! }
    // Кожна сума — свій розряд: зайвий рядок видно з самого числа.
    await deal({ ...mine, stage: "st_open", units: 1 })
    await deal({ ...mine, stage: "st_open", units: 2 })
    await deal({ ...others, stage: "st_open", units: 10 })
    await deal({ ...others, stage: "st_won", units: 20 })
    await deal({ ...foreign, stage: "st_open", units: 100 })
    await deal({ ...foreign, stage: "st_lost", units: 200 })
    const { rows } = await env.owner.query(
      `SELECT stage::text AS stage, count(*)::int AS n, sum(units)::int AS units
         FROM public.deal WHERE org_id = ANY($1::uuid[]) GROUP BY 1 ORDER BY 1`,
      [[a, b]]
    )
    expect(rows).toEqual([
      { stage: "st_lost", n: 1, units: 200 },
      { stage: "st_open", n: 4, units: 113 },
      { stage: "st_won", n: 1, units: 20 },
    ])

    const query: GroupsQuery = {
      object: DEAL,
      groupBy: by("stage"),
      sum: ["units"],
    }
    const ownSession = sessionOf(own.user)
    const pinned = { ...sessionOf(two.user), pin: a }
    const cases: [string, SessionClaims, Group[]][] = [
      [
        "own rows of tenant A",
        ownSession,
        [{ key: { stage: "Open" }, count: 2, sum: { units: 3n } }],
      ],
      [
        "two tenants, pinned to A",
        pinned,
        [
          { key: { stage: "Open" }, count: 3, sum: { units: 13n } },
          { key: { stage: "Won" }, count: 1, sum: { units: 20n } },
        ],
      ],
    ]
    // `soft`: кожні двері й кожен користувач показують власне хибне число,
    // а не лише перший з них.
    for (const [label, session, expected] of cases) {
      expect
        .soft(await groupsOf(session, query), `${label}: read`)
        .toEqual(expected)
      expect
        .soft(await wireGroups(session, query), `${label}: wire`)
        .toEqual(expected)
      expect
        .soft(await hookGroups(session, a, query), `${label}: ctx.read`)
        .toEqual(expected)
    }
    // Без закріплення той самий користувач бачить обидва тенанти: вужчий набір
    // вище дає саме `pin`.
    expect(await groupsOf(sessionOf(two.user), query)).toEqual([
      { key: { stage: "Lost" }, count: 1, sum: { units: 200n } },
      { key: { stage: "Open" }, count: 4, sum: { units: 113n } },
      { key: { stage: "Won" }, count: 1, sum: { units: 20n } },
    ])
  })

  // Мутація: будівник груп без `where`. Фільтр без параметрів: інакше
  // пропущена умова лишила б зайвий параметр, тобто помилку, а не число.
  it("2: groups count exactly the rows of the list with the same where, over every tenant of the user", async () => {
    const a = await newOrganization(env.owner)
    const b = await newOrganization(env.owner)
    const { user } = await seedMember(env.owner, [a, b], [DEAL_READER_ID])
    await deal({ org_id: a, stage: "st_open", units: 1 })
    await deal({ org_id: a, stage: "st_open", units: 2 })
    await deal({ org_id: b, stage: "st_open", units: 4 })
    // Видимий рядок тієї самої групи поза `where`.
    await deal({ org_id: a, stage: "st_open", units: null })
    const session = sessionOf(user)
    const where: Filter = { not: { attribute: "units", op: "isNull" } }

    expect(
      await groupsOf(session, { object: DEAL, where, groupBy: by("stage") })
    ).toEqual([{ key: { stage: "Open" }, count: 3 }])
    const perTenant = await groupsOf(session, {
      object: DEAL,
      where,
      groupBy: by("org"),
      sum: ["units"],
    })
    expect(perTenant).toEqual(
      sorted([
        { key: { org: a }, count: 2, sum: { units: 3n } },
        { key: { org: b }, count: 1, sum: { units: 4n } },
      ])
    )
    const list = await rt.read(session, { object: DEAL, where, limit: 200 })
    expect(list.rows).toHaveLength(3)
    expect(
      await rt.read(session, { object: DEAL, where, count: true })
    ).toEqual({ count: 3 })
  })

  // Мутація: пара — група за id, мітка — `min(…)`.
  it("3: a filter by the key of a group reads back exactly its rows, for every key type", async () => {
    const org = await newOrganization(env.owner)
    const { user } = await seedMember(env.owner, [org], [DEAL_READER_ID])
    const session = sessionOf(user)
    const site = await insertRow(env.owner, "region", { org_id: org })
    // Один id під двома видами: пару розрізняє лише мітка.
    await insertRow(env.owner, "project", { id: site, org_id: org })
    const early = "2026-01-01T10:00:00.123456+00:00"
    const late = "2026-01-01T10:00:00.123457+00:00"
    const base = { org_id: org }
    const pair = (type: string) => ({ subject_type: type, subject_id: site })
    await deal({
      ...base,
      ...pair("region"),
      site_id: site,
      stage: "st_open",
      rate: "1.5",
      at: early,
    })
    await deal({
      ...base,
      ...pair("region"),
      site_id: site,
      stage: "st_open",
      rate: "1.50",
      at: early,
    })
    await deal({
      ...base,
      ...pair("project"),
      site_id: site,
      stage: "st_won",
      rate: "1.5001",
      at: late,
    })
    await deal(base)

    // Кількості груп — із засіву; спільна для всіх ключів: 2, 1 і порожня 1.
    const counts: [string, number[]][] = [
      ["site", [1, 3]],
      ["subject", [1, 1, 2]],
      ["stage", [1, 1, 2]],
      ["rate", [1, 1, 2]],
      ["at", [1, 1, 2]],
    ]
    const reread = async (groups: readonly Group[]) => {
      for (const { key, count } of groups) {
        const where = {
          and: Object.entries(key).map(([attribute, value]) =>
            value === null
              ? { attribute, op: "isNull" }
              : { attribute, op: "eq", value }
          ),
        } as Filter
        expect(
          await rt.read(session, { object: DEAL, where, count: true }),
          JSON.stringify(key)
        ).toEqual({ count })
      }
    }
    for (const [name, expected] of counts) {
      const groups = await groupsOf(session, {
        object: DEAL,
        groupBy: by(name),
      })
      expect(groups.map((g) => g.count).sort(), name).toEqual(expected)
      expect(
        groups.filter((g) => g.key[name] === null).map((g) => g.count),
        name
      ).toEqual([1])
      await reread(groups)
    }
    expect(
      await groupsOf(session, { object: DEAL, groupBy: by("subject") })
    ).toEqual(
      sorted([
        { key: { subject: { type: "Catalog.Region", id: site } }, count: 2 },
        { key: { subject: { type: "Catalog.Project", id: site } }, count: 1 },
        { key: { subject: null }, count: 1 },
      ])
    )
    const combined = await groupsOf(session, {
      object: DEAL,
      groupBy: by("subject", "stage", "rate", "at"),
    })
    expect(combined.map((g) => g.count).sort()).toEqual([1, 1, 2])
    await reread(combined)
  })

  // Мутація: межа оператора без зайвої групи. Число — літерал спеки §5.3, а
  // не стала, яку вона ж і міряла б.
  it("4: a thousand groups is an answer, one more is a refusal", async () => {
    const org = await newOrganization(env.owner)
    const { user } = await seedMember(env.owner, [org], [DEAL_READER_ID])
    const session = sessionOf(user)
    await env.owner.query(
      `INSERT INTO public.deal (id, org_id, units)
       SELECT gen_random_uuid(), $1, n FROM generate_series(1, 1000) AS s(n)`,
      [org]
    )
    const query: GroupsQuery = { object: DEAL, groupBy: by("units") }
    const full = await groupsOf(session, query)
    expect(new Set(full.map((g) => g.key.units)).size).toBe(1000)
    await deal({ org_id: org, units: 1001 })
    expect(await rt.read(session, { object: DEAL, count: true })).toEqual({
      count: 1001,
    })
    // Кількість груп замість винятку: зайва відповідь видна числом.
    const outcome = await rt.read(session, query).then(
      (result) => result.groups.length,
      (error: unknown) => {
        if (error instanceof CommandFailure) return error.error
        throw error
      }
    )
    expect(outcome).toEqual(
      expect.objectContaining({
        code: "command.invalid",
        path: "groupBy",
        reason: "too-many-groups",
      })
    )
  })

  // Мутації: сума через `float8`; `coalesce(…, 0)`.
  it("5: sums are exact past the type of the column; a group without values sums to null", async () => {
    const org = await newOrganization(env.owner)
    const { user } = await seedMember(env.owner, [org], [DEAL_READER_ID])
    const row = { org_id: org, stage: "st_open" }
    await deal({
      ...row,
      units: 2147483647,
      big: "9223372036854775807",
      rate: "0.1",
    })
    await deal({
      ...row,
      units: 2147483646,
      big: "9223372036854775806",
      rate: "0.2",
    })
    await deal({ org_id: org, stage: "st_won" })
    expect(
      await groupsOf(sessionOf(user), {
        object: DEAL,
        groupBy: by("stage"),
        sum: ["units", "big", "rate"],
      })
    ).toEqual([
      {
        key: { stage: "Open" },
        count: 2,
        sum: { units: 4294967293n, big: 18446744073709551613n, rate: "0.3000" },
      },
      {
        key: { stage: "Won" },
        count: 1,
        sum: { units: null, big: null, rate: null },
      },
    ])
  })

  // Мутація: порожній `groupBy` без рядка підсумку на порожній вибірці.
  it("7: an empty selection has no groups, and its total is one row of zero", async () => {
    const org = await newOrganization(env.owner)
    const { user } = await seedMember(env.owner, [org], [DEAL_READER_ID])
    const session = sessionOf(user)
    await deal({ org_id: org, stage: "st_open", units: 5 })
    const total = { object: DEAL, groupBy: [], sum: ["units"] }
    expect(await groupsOf(session, total)).toEqual([
      { key: {}, count: 1, sum: { units: 5n } },
    ])
    const where: Filter = { attribute: "units", op: "eq", value: 6 }
    expect(
      await groupsOf(session, {
        object: DEAL,
        where,
        groupBy: by("stage"),
        sum: ["units"],
      })
    ).toEqual([])
    expect(await groupsOf(session, { ...total, where })).toEqual([
      { key: {}, count: 0, sum: { units: null } },
    ])
  })
})

describe("read groups over a register", () => {
  /** Проведений документ `Shipment` від імені `session`. */
  async function ship(
    session: SessionClaims,
    org: string,
    date: string,
    lines: readonly [region: string | null, good: string | null, qty: string][]
  ) {
    const object = objectOf(env, SHIPMENT)
    const line = object.tabularSections.find((s) => s.name === "lines")!.keyName
    const id = randomUUID()
    const created = await rt.run(session, {
      action: "create",
      object: SHIPMENT,
      id,
      values: { org, date },
      tabularSections: {
        lines: lines.map(([region, good, qty]) => ({
          [line]: randomUUID(),
          region,
          good,
          qty,
        })),
      },
    } as Operation)
    await rt.run(session, {
      action: "post",
      object: SHIPMENT,
      id,
      expectedVersion: created.operations[0]!.row![
        object.versionName
      ] as number,
    } as Operation)
  }

  // Мутації: групування за іншим виміром під ім'ям першого; RLS вимкнено на
  // рухах і на місячній таблиці — обидві читає `turnovers`.
  it("6: groups over turnovers equal the sums of the page, under the tenant and the dimension of the reader", async () => {
    const a = await newOrganization(env.owner)
    const b = await newOrganization(env.owner)
    const writer = await seedMember(env.owner, [a, b], [SHIPMENT_WRITER_ID])
    const full = await seedMember(env.owner, [a], [SHIPPED_READER_ID])
    const narrow = await seedMember(env.owner, [a], [SHIPPED_REGION_READER_ID])
    const none = await seedMember(env.owner, [a], [])
    const north = await insertRow(env.owner, "region", { org_id: a })
    const south = await insertRow(env.owner, "region", { org_id: a })
    const foreign = await insertRow(env.owner, "region", { org_id: b })
    const bolt = await insertRow(env.owner, "good", {})
    const nut = await insertRow(env.owner, "good", {})
    // Рядок регістра відомостей ключа `id` не має.
    await env.owner.query(
      "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
      [a, narrow.members[0]!, north]
    )
    const session = sessionOf(writer.user)
    await ship(session, a, "2026-01-05T10:00:00+00:00", [[north, bolt, "1"]])
    await ship(session, a, "2026-01-20T10:00:00+00:00", [
      [north, bolt, "1"],
      [north, nut, "3"],
      [south, bolt, "7"],
    ])
    await ship(session, b, "2026-01-20T10:00:00+00:00", [
      [foreign, bolt, "100"],
    ])
    const { rows } = await env.owner.query(
      `SELECT org_id AS org, good_id AS good, sum(qty)::text AS qty
         FROM public.shipped WHERE org_id = ANY($1::uuid[]) GROUP BY 1, 2`,
      [[a, b]]
    )
    expect(rows).toHaveLength(3)
    expect(rows).toEqual(
      expect.arrayContaining([
        { org: a, good: bolt, qty: "9.00" },
        { org: a, good: nut, qty: "3.00" },
        { org: b, good: bolt, qty: "100.00" },
      ])
    )

    type Expected = [value: string, count: number, qty: string][]
    /**
     * Групи за `name`: числа засіву, потім — суми сторінки того джерела.
     * `soft`: кожен читач показує власне хибне число.
     */
    const check = async (
      label: string,
      user: string,
      from: string | null,
      name: "region" | "good",
      expected: Expected
    ) => {
      const read = {
        register: SHIPPED,
        source: { virtualTable: "turnovers" as const, from, to: null },
      }
      const groups = await groupsOf(sessionOf(user), {
        ...read,
        groupBy: by(name),
        sum: ["qty"],
      })
      expect.soft(groups, label).toEqual(
        sorted(
          expected.map(([value, count, qty]) => ({
            key: { [name]: value },
            count,
            sum: { qty },
          }))
        )
      )
      const page = await rt.read(sessionOf(user), { ...read, limit: 200 })
      const sums = new Map<unknown, number>()
      for (const row of page.rows)
        sums.set(row[name], (sums.get(row[name]) ?? 0) + Number(row.qty))
      expect
        .soft(
          new Map(groups.map((g) => [g.key[name], Number(g.sum!.qty)])),
          `${label}: page`
        )
        .toEqual(sums)
    }

    await check("tenant, by region", full.user, null, "region", [
      [north, 2, "5.00"],
      [south, 1, "7.00"],
    ])
    await check("tenant, by good", full.user, null, "good", [
      [bolt, 2, "9.00"],
      [nut, 1, "3.00"],
    ])
    // Межа всередині місяця читає рухи, а не лише місячну таблицю.
    await check(
      "tenant, inside a month",
      full.user,
      "2026-01-15T00:00:00+00:00",
      "good",
      [
        [bolt, 2, "8.00"],
        [nut, 1, "3.00"],
      ]
    )
    await check("one region, by region", narrow.user, null, "region", [
      [north, 2, "5.00"],
    ])
    await check("one region, by good", narrow.user, null, "good", [
      [bolt, 1, "2.00"],
      [nut, 1, "3.00"],
    ])
    await check("no right", none.user, null, "good", [])
  })

  /** Рівні плану груп під роллю запиту `session`, як їх читає сервер. */
  async function levelsOf(session: SessionClaims, query: RegisterLevelsQuery) {
    const prepared = prepareRegisterLevels(env.catalog, query)
    if ("error" in prepared) throw new Error(prepared.error.code)
    await env.owner.query("BEGIN")
    try {
      await asRole(env.owner, "user", session)
      return await executeLevels(
        prepared.object,
        prepared.plan,
        async ({ text, params }) => (await env.owner.query(text, params)).rows
      )
    } finally {
      await env.owner.query("ROLLBACK")
    }
  }

  // Кейс 3 спеки звітів (`docs/superpowers/specs/2026-12-24-reports-design.md`
  // §5.7) над самим планом груп. DB, бо число `GROUPING(…)` і рядки
  // `GROUPING SETS` дає Postgres. Мутації: рівень за `NULL` ключа; зворотний
  // порядок бітів; рівень підсумку випав з оператора; межа без зайвого рядка.
  it("8: one statement counts every level, and an empty dimension is not its total", async () => {
    const a = await newOrganization(env.owner)
    const b = await newOrganization(env.owner)
    const writer = await seedMember(env.owner, [a, b], [SHIPMENT_WRITER_ID])
    const reader = await seedMember(env.owner, [a], [SHIPPED_READER_ID])
    const north = await insertRow(env.owner, "region", { org_id: a })
    const south = await insertRow(env.owner, "region", { org_id: a })
    const bolt = await insertRow(env.owner, "good", {})
    const session = sessionOf(writer.user)
    const date = "2026-01-20T10:00:00+00:00"
    // Кожен рух — свій розряд: зайвий чи втрачений видно з самого числа.
    await ship(session, a, date, [
      [north, bolt, "1"],
      [north, null, "10"],
      [south, bolt, "100"],
      [south, null, "1000"],
    ])
    await ship(session, a, date, [[null, null, "10000"]])
    await ship(session, b, date, [[null, null, "100000"]])
    const { rows } = await env.owner.query(
      `SELECT org_id AS org, region_id AS region, good_id AS good, qty::text AS qty
         FROM public.shipped WHERE org_id = ANY($1::uuid[]) ORDER BY qty`,
      [[a, b]]
    )
    expect(rows).toEqual([
      { org: a, region: north, good: bolt, qty: "1.00" },
      { org: a, region: north, good: null, qty: "10.00" },
      { org: a, region: south, good: bolt, qty: "100.00" },
      { org: a, region: south, good: null, qty: "1000.00" },
      { org: a, region: null, good: null, qty: "10000.00" },
      { org: b, region: null, good: null, qty: "100000.00" },
    ])

    const query: RegisterLevelsQuery = {
      register: SHIPPED,
      source: { virtualTable: "turnovers", from: null, to: null },
      groupBy: by("region", "good"),
      sum: ["qty"],
      levels: [["region", "good"], ["region"], ["good"], []],
      max: 11,
      fold: { measures: ["qty"] },
    }
    const of = (
      level: string[],
      key: Record<string, unknown>,
      count: number,
      qty: string | null
    ) => ({ level, key, count, sum: { qty } })
    const both = ["region", "good"]
    const answer = await levelsOf(sessionOf(reader.user), query)
    expect(answer).toHaveLength(11)
    expect(answer).toEqual(
      expect.arrayContaining([
        of(both, { region: north, good: bolt }, 1, "1.00"),
        of(both, { region: north, good: null }, 1, "10.00"),
        of(both, { region: south, good: bolt }, 1, "100.00"),
        of(both, { region: south, good: null }, 1, "1000.00"),
        of(both, { region: null, good: null }, 1, "10000.00"),
        of(["region"], { region: north }, 2, "11.00"),
        of(["region"], { region: south }, 2, "1100.00"),
        of(["region"], { region: null }, 1, "10000.00"),
        of(["good"], { good: bolt }, 2, "101.00"),
        of(["good"], { good: null }, 3, "11010.00"),
        of([], {}, 5, "11111.00"),
      ])
    )
    // Рядків рівно межа — відповідь вище; на один більше — відмова.
    expect(
      await levelsOf(sessionOf(reader.user), { ...query, max: 10 })
    ).toMatchObject({ error: { reason: "too-many-groups" } })

    // Пара — один біт рівня, хоч у ключі дві колонки.
    const recorders = await levelsOf(sessionOf(reader.user), {
      ...query,
      source: {
        virtualTable: "turnoversByPeriod",
        from: null,
        to: null,
        periodicity: "recorder",
      },
      groupBy: by("recorder", "good"),
      levels: [["recorder"], ["good"], []],
    })
    const pair = { type: "Document.Shipment", id: expect.any(String) }
    expect(recorders).toHaveLength(5)
    expect(recorders).toEqual(
      expect.arrayContaining([
        // Рахуються рядки згортання за (документ, товар), а не рухи.
        of(["recorder"], { recorder: pair }, 2, "1111.00"),
        of(["recorder"], { recorder: pair }, 1, "10000.00"),
        of(["good"], { good: bolt }, 1, "101.00"),
        of(["good"], { good: null }, 2, "11010.00"),
        of([], {}, 3, "11111.00"),
      ])
    )

    // Порожня вибірка має лише загальний підсумок.
    expect(
      await levelsOf(sessionOf(reader.user), {
        ...query,
        where: { attribute: "region", op: "eq", value: randomUUID() },
      })
    ).toEqual([of([], {}, 0, null)])
  })
})
