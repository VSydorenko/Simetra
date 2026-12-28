import { randomInt, randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  reportKeyParts,
  reportResultSchema,
  type Filter,
  type ReportResult,
  type ReportSettings,
  type SessionClaims,
} from "simetra/model"
import {
  createAgentToolCatalog,
  createDataHandler,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import { nested } from "../../../simetra/src/model/__tests__/report-tree"
import { ORG_KIND_ID } from "../../../simetra/test/support"
import {
  inMaintenance,
  serviceUser,
} from "../../../simetra/test/db/rights-seed"
import { insertRow, newOrganization } from "./read-groups.support"
import {
  NAMES_ROLE_ID,
  OWN_DOCUMENTS_ROLE_ID,
  READER_ROLE_ID,
  REGION_READER_ROLE_ID,
  REPORT_ID,
  USER_ROLE_ID,
  heldReportTarget,
  move,
  moveBatches,
} from "./report-numbers.support"
import { commandRefusal, committed, seedMember, sessionOf } from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Числа `runtime.report` наскрізь (спека звітів §5.7, кейси 1–4 і 10). DB, бо
 * рядки вирішує RLS, а суми, рівні, ділення й округлення рахує Postgres.
 * Еталон — пряма сума рухів у таблиці чи літерали, без функцій віртуальних
 * таблиць; межі періоду — літерали UTC з мікросекундами. Кожен кейс має
 * власний тенант.
 */

const target = heldReportTarget()
let url = ""
const login = heldLogin(() => url, "report_numbers")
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

const report = () => env.catalog.reports!.find((r) => r.id === REPORT_ID)!
const idOf = (list: readonly { id: string; name: string }[], name: string) =>
  list.find((e) => e.name === name)!.id
const field = (name: string) => idOf(report().fields, name)
const measure = (name: string) => idOf(report().measures, name)

type Period = ReportSettings["period"]
const OPEN: Period = { from: null, to: null }

interface Query {
  period?: Period
  groups?: string[]
  measures: string[]
  where?: Filter
  order?: ReportSettings["order"]
}
const form = (
  session: SessionClaims,
  { period = OPEN, groups = [], measures, where, order }: Query,
  from: CommandRuntime = rt
) =>
  from.report(session, {
    report: REPORT_ID,
    settings: {
      variant: report().variants[0]!.id,
      period,
      parts: [
        { rows: nested(...groups.map((name) => ({ field: field(name) }))) },
      ],
      measures: measures.map(measure),
      ...(where === undefined ? {} : { filters: [{ where }] }),
      ...(order === undefined ? {} : { order }),
    },
  })

/** Єдина частина результату; поля ключа дає дерево застосованих налаштувань. */
async function partOf(...args: Parameters<typeof form>) {
  const { applied, parts } = await form(...args)
  const { columns, rows } = parts[0]!
  const tree = applied.settings.parts[0]!.rows
  return {
    columns,
    rows: rows.map(({ node, key, cells }) => ({
      ...{ node, cells, key: reportKeyParts(tree, node, key) },
    })),
  }
}

/** Рядки звіту за ключем `поле=значення`; `missing` — зі знаком питання. */
async function table(session: SessionClaims, query: Query) {
  const { columns, rows } = await partOf(session, query)
  expect(columns).toEqual(
    query.measures.map((name) => ({
      id: measure(name),
      node: [],
      measure: measure(name),
      path: [],
    }))
  )
  const out: Record<string, string[]> = {}
  for (const { node, key, cells } of rows) {
    // Гілка одна: місце каже лише рівень.
    expect(node).toEqual(key.map(() => 0))
    // Рівень — початок переліку груп.
    expect(key.map((part) => part.field)).toEqual(
      (query.groups ?? []).slice(0, key.length).map(field)
    )
    const label = key
      .map(({ value }) =>
        value.type === "empty"
          ? "∅"
          : value.type === "value"
            ? String(value.value)
            : "id" in value
              ? value.id
              : value.type
      )
      .join("/")
    expect(Object.hasOwn(out, label)).toBe(false)
    out[label] = cells.map((cell) =>
      "value" in cell ? cell.value : `?${cell.missing}`
    )
  }
  return out
}

/** Новий тенант і його читач із `use`: повний або лише регіону `region`. */
async function tenant() {
  const org = await newOrganization(env.owner)
  const { user } = await seedMember(
    env.owner,
    [org],
    [USER_ROLE_ID, READER_ROLE_ID]
  )
  return { org, session: sessionOf(user) }
}
async function regionReader(org: string, region: string) {
  const { user, members } = await seedMember(
    env.owner,
    [org],
    [USER_ROLE_ID, REGION_READER_ROLE_ID]
  )
  await env.owner.query(
    "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
    [org, members[0], region]
  )
  return sessionOf(user)
}
const newRegion = (org: string) =>
  insertRow(env.owner, "region", { org_id: org })
const newGood = () => insertRow(env.owner, "good", {})

describe("the numbers of every level", () => {
  // Мутації: політика читання регістра — `true`; рівень як підмножина рядка.
  it("1: every level and measure equals the direct sum of the movements, for a full reader and a reader of one region", async () => {
    const { org, session } = await tenant()
    const [r1, r2, g1, g2] = [
      await newRegion(org),
      await newRegion(org),
      await newGood(),
      await newGood(),
    ]
    const narrow = await regionReader(org, r1)
    const values = (n: number) => ({
      amount: `${n}.25`,
      units: n,
      pieces: `${n}.125`,
      weight: `${n}.5`,
    })
    const before = "2025-02-20T10:00:00.000001Z"
    const inside = "2025-03-15T10:00:00.500000Z"
    await move(env.owner, org, [
      { period: before, region: r1, good: g1, batch: 1, ...values(1) },
      { period: before, region: r2, good: g1, batch: 2, ...values(20) },
      { period: inside, region: r1, good: g1, batch: 1, ...values(300) },
      { period: inside, region: r1, good: g2, batch: 1, ...values(4000) },
      { period: inside, region: r2, good: g2, ...values(50_000) },
      {
        period: "2025-03-16T00:00:00Z",
        type: "Expense",
        region: r1,
        good: g1,
        batch: 1,
        ...values(7),
      },
      {
        period: "2025-04-20T00:00:00Z",
        region: r1,
        good: g1,
        batch: 1,
        ...values(900_000),
      },
    ])
    const from = "2025-03-09T22:00:00.000000Z"
    const to = "2025-03-30T20:59:59.999999Z"
    const dims = ["region_id", "good_id", "batch"]
    const direct = async (region: string | null) => {
      const out: Record<string, string[]> = {}
      for (let level = 0; level <= dims.length; level++) {
        const by = dims.slice(0, level)
        const signed = "CASE WHEN movement_type = 'Expense' THEN -1 ELSE 1 END"
        const within = "period >= $3::timestamptz"
        const { rows } = await env.owner.query<Record<string, string | null>>(
          `SELECT ${[...by.map((c) => `${c}::text`), ""].join(", ")}
             coalesce(sum(amount * ${signed}) FILTER (WHERE NOT ${within}), 0.00)::text AS m0,
             coalesce(sum(amount) FILTER (WHERE ${within} AND movement_type = 'Receipt'), 0.00)::text AS m1,
             coalesce(sum(amount) FILTER (WHERE ${within} AND movement_type = 'Expense'), 0.00)::text AS m2,
             coalesce(sum(amount * ${signed}), 0.00)::text AS m3,
             coalesce(sum(units) FILTER (WHERE ${within} AND movement_type = 'Receipt'), 0)::text AS m4
             FROM public.settled
            WHERE org_id = $1 AND ($2::uuid IS NULL OR region_id = $2) AND period <= $4::timestamptz
            ${level === 0 ? "" : `GROUP BY ${by.join(", ")}`}`,
          [org, region, from, to]
        )
        for (const row of rows)
          out[by.map((c) => row[c] ?? "∅").join("/")] = [0, 1, 2, 3, 4].map(
            (i) => row[`m${i}`]!
          )
      }
      return out
    }
    const query: Query = {
      period: { from: "2025-03-10", to: "2025-03-30" },
      groups: ["region", "good", "batch"],
      measures: ["opening", "receipt", "expense", "closing", "units"],
    }
    const full = await direct(null)
    const own = await direct(r1)
    // Стан: вузький читач має менше рядків і менший підсумок.
    expect(full[""]).toEqual(["21.50", "54300.75", "7.25", "54315.00", "54300"])
    expect(own[""]).toEqual(["1.25", "4300.50", "7.25", "4294.50", "4300"])
    expect([Object.keys(full).length, Object.keys(own).length]).toEqual([11, 6])
    expect(await table(session, query)).toEqual(full)
    expect(await table(narrow, query)).toEqual(own)
  })

  // Мутація: рівень рядка — за `NULL` ключа.
  it("3: an empty dimension and a subtotal are different rows", async () => {
    const { org, session } = await tenant()
    const [r1, g1] = [await newRegion(org), await newGood()]
    const at = "2025-02-01T10:00:00Z"
    await move(env.owner, org, [
      { period: at, region: r1, good: g1, amount: "1" },
      { period: at, region: r1, good: null, amount: "10" },
      { period: at, region: null, good: null, amount: "100" },
    ])
    expect(
      await table(session, {
        groups: ["region", "good"],
        measures: ["closing"],
      })
    ).toEqual({
      [`${r1}/${g1}`]: ["1.00"],
      [`${r1}/∅`]: ["10.00"],
      "∅/∅": ["100.00"],
      [r1]: ["11.00"],
      "∅": ["100.00"],
      "": ["111.00"],
    })
  })

  it("a filter by a field outside the groups acts; the scope is a reference to its root", async () => {
    const { org, session } = await tenant()
    const [r1, r2] = [await newRegion(org), await newRegion(org)]
    await move(env.owner, org, [
      { period: "2025-02-01T10:00:00Z", region: r1, amount: "1" },
      { period: "2025-02-01T10:00:00Z", region: r2, amount: "10" },
    ])
    const { rows } = await partOf(session, {
      groups: ["tenant"],
      measures: ["closing"],
      where: { attribute: field("region"), op: "eq", value: r2 },
    })
    expect(rows.find((row) => row.key.length === 1)).toEqual({
      node: [0],
      key: [
        {
          field: field("tenant"),
          value: {
            // Організації цей читач не читає.
            type: "hiddenRef",
            ref: { kind: "Catalog", name: "Organization" },
            id: org,
          },
        },
      ],
      cells: [{ value: "10.00" }],
    })
  })
})

describe("the period", () => {
  /**
   * Рух на мить до межі, на межу й після неї; кожен — свій розряд. Мутації:
   * `to` — початок дня; `opening` на сам `from`.
   */
  it.each([
    [
      "a day of 23 hours",
      { from: "2025-03-10", to: "2025-03-30" },
      ["2025-03-09T21:59:59.999999Z", "2025-03-09T22:00:00.000000Z"],
      ["2025-03-30T20:59:59.999999Z", "2025-03-30T21:00:00.000000Z"],
    ],
    [
      "a day of 25 hours",
      { from: "2025-10-10", to: "2025-10-26" },
      ["2025-10-09T20:59:59.999999Z", "2025-10-09T21:00:00.000000Z"],
      ["2025-10-26T21:59:59.999999Z", "2025-10-26T22:00:00.000000Z"],
    ],
  ])("2: takes both bounds to the microsecond, %s", async (_, ...rest) => {
    const [{ from, to }, [beforeFrom, atFrom], [atTo, afterTo]] = rest
    const { org, session } = await tenant()
    await move(env.owner, org, [
      { period: beforeFrom!, amount: "1" },
      { period: atFrom!, amount: "10" },
      { period: atTo!, amount: "100" },
      { period: atTo!, type: "Expense", amount: "0.5" },
      { period: afterTo!, amount: "1000" },
    ])
    const measures = ["opening", "receipt", "expense", "closing"]
    const total = async (period: Period) =>
      (await table(session, { period, measures }))[""]
    expect(await total({ from, to })).toEqual([
      "1.00",
      "110.00",
      "0.50",
      "110.50",
    ])
    expect(await total({ from: null, to })).toEqual([
      "0.00",
      "111.00",
      "0.50",
      "110.50",
    ])
    expect(await total({ from, to: null })).toEqual([
      "1.00",
      "1110.00",
      "0.50",
      "1110.50",
    ])
    expect(await total(OPEN)).toEqual(["0.00", "1111.00", "0.50", "1110.50"])
  })
})

describe("derived measures and scales", () => {
  const derived = [
    "delta",
    "third",
    "thrice",
    "half",
    "price",
    "priceUp",
    "marked",
    "long",
    "ratio",
    "mixed",
    "used",
  ]

  // Мутації — у звіті задачі: згорнути формулу з рядків; округлити складник;
  // не успадкувати `onlyBy`; прибрати `NULLIF`; ділити цілі; без запасу знаків.
  it("4: a derived measure is computed on every level from the sums of that level", async () => {
    const { org, session } = await tenant()
    const [g1, g2] = [await newGood(), await newGood()]
    const at = "2025-02-01T10:00:00Z"
    await move(env.owner, org, [
      { period: at, good: g1, amount: "1", units: 3, pieces: "0.750" },
      { period: at, good: g1, type: "Expense", units: 1 },
      // Дільник нуль: `undefined` тут, а підсумок має значення.
      { period: at, good: g2, amount: "2", units: 0, pieces: "0" },
    ])
    const long = `0.${"3".repeat(30)}`
    expect(
      await table(session, { groups: ["good"], measures: derived })
    ).toEqual({
      [g1]: [
        "1.00",
        "0.3",
        "1.00",
        "1.5",
        "1.33",
        "2.7",
        "1.005",
        long,
        "0.13",
        "0.00",
        "0.33",
      ],
      [g2]: [
        "2.00",
        "?undefined",
        "?undefined",
        "0.0",
        "?undefined",
        "?undefined",
        "2.010",
        "?undefined",
        "?undefined",
        "?undefined",
        "?undefined",
      ],
      // Сума рядків дала б тут інше: третина — 0.3, а не 1.0. `price` без
      // товару змісту не має, і `priceUp` успадковує це через складник.
      "": [
        "3.00",
        "1.0",
        "3.00",
        "1.5",
        "?notApplicable",
        "?notApplicable",
        "3.015",
        `1.${"0".repeat(30)}`,
        "0.13",
        "0.00",
        "0.33",
      ],
    })
  })

  it("4: a quotient as a factor and as a divisor keeps its denominator", async () => {
    const { org, session } = await tenant()
    const [g1, g2] = [await newGood(), await newGood()]
    const at = "2025-02-01T10:00:00Z"
    await move(env.owner, org, [
      { period: at, good: g1, amount: "1", units: 8 },
      { period: at, good: g1, type: "Expense", units: 2 },
      // `spent` нуль, `units` ні: дільник дільника.
      { period: at, good: g2, amount: "3", units: 8 },
    ])
    expect(
      await table(session, {
        groups: ["good"],
        measures: ["percent", "inverse"],
      })
    ).toEqual({
      [g1]: ["25.0", "0.25"],
      [g2]: ["0.0", "?undefined"],
      "": ["12.5", "0.50"],
    })
  })

  it("4: a measure of two fields has a value only on a level with both", async () => {
    const { org, session } = await tenant()
    const good = await newGood()
    await move(env.owner, org, [
      {
        period: "2025-02-01T10:00:00Z",
        good,
        batch: 1,
        units: 2,
        pieces: "0.5",
      },
    ])
    const no = ["?notApplicable", "?notApplicable"]
    const both = ["0.500", "2.500"]
    const measures = ["exact", "both"]
    expect(
      await table(session, { groups: ["good", "batch"], measures })
    ).toEqual({ [`${good}/1`]: both, [good]: no, "": no })
    expect(
      await table(session, { groups: ["batch", "good"], measures })
    ).toEqual({ [`1/${good}`]: both, "1": no, "": no })
  })

  // Доказ розшифровки: поле клітинки стоїть у відборі, а число те саме.
  it("4: a filter that holds the onlyBy field gives the number of the cell, for an empty group too", async () => {
    const { org, session } = await tenant()
    const good = await newGood()
    const at = "2025-02-01T10:00:00Z"
    await move(env.owner, org, [
      { period: at, good, amount: "5", pieces: "2.5" },
      { period: at, amount: "7", pieces: "1.25" },
    ])
    const measures = ["pieces", "price"]
    const cells = await table(session, { groups: ["good"], measures })
    expect(cells[""]![0]).toBe("?notApplicable")
    for (const [cell, leaf] of [
      [good, { op: "eq", value: good }],
      ["∅", { op: "isNull" }],
    ] as const) {
      expect(cells[cell]).not.toContain("?notApplicable")
      const where = { attribute: field("good"), ...leaf } as Filter
      expect(await table(session, { measures, where })).toEqual({
        "": cells[cell],
      })
    }
  })

  it("4: a level outside onlyBy wins over a division by zero", async () => {
    const { org, session } = await tenant()
    await move(env.owner, org, [
      { period: "2025-02-01T10:00:00Z", good: await newGood(), amount: "5" },
    ])
    const rows = await table(session, {
      groups: ["good"],
      measures: ["price", "pieces"],
    })
    expect(Object.values(rows).sort()).toEqual([
      ["?notApplicable", "?notApplicable"],
      ["?undefined", "0.000"],
    ])
  })

  it("4: an empty result is one total row: zeros of the scale, undefined and notApplicable by the rules", async () => {
    const { session } = await tenant()
    const query = {
      groups: ["region", "good"],
      measures: ["closing", "units", "weight", "pieces", ...derived],
    }
    expect(await table(session, query)).toEqual({
      "": [
        "0.00",
        "0",
        "0",
        "?notApplicable",
        "0.00",
        "?undefined",
        "?undefined",
        "0.0",
        "?notApplicable",
        "?notApplicable",
        "0.000",
        "?undefined",
        "?undefined",
        "?undefined",
        "?undefined",
      ],
    })
  })

  it("a sum has the scale of its resource; a resource without one keeps the digits of the database", async () => {
    const { org, session } = await tenant()
    const good = await newGood()
    const at = "2025-02-01T10:00:00Z"
    await move(env.owner, org, [
      { period: at, good, amount: "1", units: 2, pieces: "3", weight: "4.5" },
      {
        period: at,
        good,
        amount: "1",
        units: 2,
        pieces: "3",
        weight: "0.0625",
      },
    ])
    const rows = await table(session, {
      groups: ["good"],
      measures: ["receipt", "units", "pieces", "weight"],
    })
    expect(rows[good]).toEqual(["2.00", "4", "6.000", "4.5625"])
  })
})

describe("names of references and the order of rows", () => {
  const at = "2025-02-01T10:00:00Z"
  const keysOf = ({ parts }: ReportResult) =>
    parts[0]!.rows.map(({ key }) => key.at(-1))
  const named = (kind: string, name: string) => (id: string, text: string) => ({
    type: "ref",
    ref: { kind, name },
    id,
    presentation: text,
  })
  const member = async (org: string, roles: string[]) =>
    (await seedMember(env.owner, [org], [USER_ROLE_ID, ...roles])).user

  // Мутації: `hiddenRef` як `empty`; ключ без назви відкинуто; RLS довідника
  // вимкнено.
  it("9: a row the reader may not see is hiddenRef, its number and the totals stay", async () => {
    const { org, session: narrow } = await tenant()
    const full = sessionOf(await member(org, [READER_ROLE_ID, NAMES_ROLE_ID]))
    // Код унікальний на весь довідник, тож хвіст — випадковий.
    const tail = randomInt(1_000_000)
    const [nine, ten] = [9_000_000 + tail, 10_000_000 + tail]
    const good9 = await insertRow(env.owner, "good", { code: nine })
    const good10 = await insertRow(env.owner, "good", { code: ten })
    const region = await insertRow(env.owner, "region", {
      org_id: org,
      description: "Північ",
    })
    await move(env.owner, org, [
      { period: at, region, good: good10, amount: "1" },
      { period: at, region, good: good9, amount: "20" },
      { period: at, amount: "300" },
    ])
    const [good, regionRef, tenantRef] = [
      named("Catalog", "Good"),
      named("Catalog", "Region"),
      named("Catalog", "Organization"),
    ]
    const by = (group: string) => ({ groups: [group], measures: ["closing"] })
    const goods = await form(full, by("good"))
    // Числовий код — текстом, а стоїть як число: за текстом 10… було б першим.
    expect(keysOf(goods)).toEqual([
      undefined,
      good(good9, String(nine)),
      good(good10, String(ten)),
      { type: "empty" },
    ])
    expect(keysOf(await form(full, by("region")))).toEqual([
      undefined,
      regionRef(region, "Північ"),
      { type: "empty" },
    ])
    const [, own] = keysOf(await form(full, by("tenant")))
    const { rows: tenants } = await env.owner.query<{ description: string }>(
      "SELECT description FROM public.organization WHERE id = $1",
      [org]
    )
    expect(own).toEqual({
      ...tenantRef(org, ""),
      presentation: tenants[0]!.description,
    })

    const hidden = await form(narrow, by("good"))
    const byId = (key: string | undefined) =>
      hidden.parts[0]!.rows.find(({ key: [part] }) =>
        key === undefined
          ? part === undefined
          : part !== undefined && "id" in part && part.id === key
      )!
    for (const [id, amount] of [
      [good9, "20.00"],
      [good10, "1.00"],
    ] as const) {
      expect(byId(id).key[0]!).toEqual({
        type: "hiddenRef",
        ref: { kind: "Catalog", name: "Good" },
        id,
      })
      expect(byId(id).cells).toEqual([{ value: amount }])
    }
    expect(byId(undefined).cells).toEqual([{ value: "321.00" }])
    expect(hidden.parts[0]!.rows.at(-1)!.key[0]!).toEqual({
      type: "empty",
    })
  })

  // Мутація: сховане стоїть там само, де видиме (`placeOf`).
  it("a hidden row stands after the visible ones by its id, whatever its name", async () => {
    const { org } = await tenant()
    const user = await member(org, [READER_ROLE_ID, OWN_DOCUMENTS_ROLE_ID])
    const document = (id: string, number: number, owner?: string) =>
      insertRow(env.owner, "settlement", {
        id,
        org_id: org,
        date: at,
        number,
        ...(owner === undefined ? {} : { owner_id: owner }),
      })
    // Номери схованих ідуть проти їхніх `id` і оточують видимі.
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string]
    const [nine, ten] = [randomUUID(), randomUUID()]
    await committed(env.owner, async () => {
      await document(low, 20)
      await document(high, 1)
      await document(ten, 10, user)
      await document(nine, 9, user)
    })
    await move(
      env.owner,
      org,
      [high, ten, low, nine].map((id) => ({
        period: at,
        document: id,
        amount: "1",
      }))
    )
    const query = { groups: ["document"], measures: ["closing"] }
    // Документ зветься номером, тож несе й дату; схований — ні того, ні того.
    const visible = (id: string, number: string) => ({
      ...named("Document", "Settlement")(id, number),
      date: "2025-02-01T10:00:00+00:00",
    })
    const hidden = (id: string) => ({
      type: "hiddenRef",
      ref: { kind: "Document", name: "Settlement" },
      id,
    })
    expect(keysOf(await form(sessionOf(user), query))).toEqual([
      undefined,
      visible(nine, "9"),
      visible(ten, "10"),
      hidden(low),
      hidden(high),
    ])
    // За спаданням перевертаються лише видимі.
    expect(
      keysOf(
        await form(sessionOf(user), {
          ...query,
          order: [{ by: field("document"), direction: "desc" }],
        })
      )
    ).toEqual([
      undefined,
      visible(ten, "10"),
      visible(nine, "9"),
      hidden(low),
      hidden(high),
    ])
    // Стан: усі назви є, і за ними порядок інший.
    const all = sessionOf(await member(org, [READER_ROLE_ID, NAMES_ROLE_ID]))
    expect(keysOf(await form(all, query)).slice(1)).toEqual([
      visible(high, "1"),
      visible(nine, "9"),
      visible(ten, "10"),
      visible(low, "20"),
    ])
  })

  // Мутація: транзакція звіту — `READ COMMITTED`.
  it("11: a name changed between the numbers and the names is the old one", async () => {
    const { org } = await tenant()
    const session = sessionOf(
      await member(org, [READER_ROLE_ID, NAMES_ROLE_ID])
    )
    const region = await insertRow(env.owner, "region", {
      org_id: org,
      description: "Стара",
    })
    await move(env.owner, org, [{ period: at, region, amount: "1" }])
    const inner = fromPgPool(env.direct)
    let renamed = 0
    const between = await runtime(env, {
      connect: async () => {
        const client = await inner.connect()
        return {
          release: (destroy) => client.release(destroy),
          query: async (text, params) => {
            if (text.includes('FROM "public"."region" t')) {
              renamed++
              await env.owner.query(
                "UPDATE public.region SET description = 'Нова' WHERE id = $1",
                [region]
              )
            }
            return client.query(text, params)
          },
        }
      },
    })
    const query = { groups: ["region"], measures: ["closing"] }
    const nameOf = async (from: CommandRuntime) =>
      keysOf(await form(session, query, from))[1]
    const name = named("Catalog", "Region")
    expect(await nameOf(between)).toEqual(name(region, "Стара"))
    expect(renamed).toBe(1)
    expect(await nameOf(rt)).toEqual(name(region, "Нова"))
  })

  it("applied: the settings, the moments of the period, the covered scopes and the time", async () => {
    const { org, session } = await tenant()
    const query: Query = {
      period: { from: "2025-03-10", to: "2025-03-30" },
      groups: ["batch"],
      measures: ["closing"],
    }
    const before = Date.now()
    const { applied } = await form(session, query)
    expect(applied).toMatchObject({
      report: REPORT_ID,
      readHash: report().readHash,
      settings: { period: query.period, measures: [measure("closing")] },
      period: {
        from: "2025-03-09T22:00:00.000000Z",
        to: "2025-03-30T20:59:59.999999Z",
      },
      scopes: [{ source: report().sources[0]!.id, ids: [org] }],
    })
    expect(Math.abs(Date.parse(applied.formedAt) - before)).toBeLessThan(60_000)
  })
})

describe("the bound of rows", () => {
  // Мутація: просити рівно межу.
  it("10: exactly 10 000 rows with the total are a result, one more is refused and names the report", async () => {
    const { org, session } = await tenant()
    await moveBatches(env.owner, org, 0, 9_999)
    const query = { groups: ["batch"], measures: ["closing"] }
    // Дротом, як екран: відповідь ціла, а відмова — з причиною.
    const answer = async () => {
      const { variants, readHash } = report()
      const settings: ReportSettings = {
        variant: variants[0]!.id,
        period: OPEN,
        parts: [{ rows: [{ field: field("batch") }] }],
        measures: [measure("closing")],
      }
      return createDataHandler(rt)(
        session,
        {
          subject: session.sub,
          request: { type: "report", report: REPORT_ID, readHash, settings },
        },
        {
          secFetchSite: "same-origin",
          origin: "https://app.example",
          expectedOrigin: "https://app.example",
        }
      )
    }
    const {
      parts: [part],
      applied,
    } = await form(session, query)
    const { rows } = part!
    expect(rows).toHaveLength(10_000)
    const response = await answer()
    if (!response.ok) throw new Error(JSON.stringify(response.error))
    const value = reportResultSchema.parse(response.value)
    expect(value.parts[0]!.rows).toEqual(rows)
    expect(value.applied.readHash).toBe(applied.readHash)
    expect(rows.filter((row) => row.key.length === 0)).toEqual([
      { node: [], key: [], cells: [{ value: "9999.00" }] },
    ])
    await moveBatches(env.owner, org, 10_000, 1)
    expect(await answer()).toMatchObject({
      ok: false,
      error: {
        code: "command.invalid",
        reason: "too-many-groups",
        object: REPORT_ID,
      },
    })
    expect(await commandRefusal(form(session, query))).toEqual({
      code: "command.invalid",
      reason: "too-many-groups",
      path: "settings.parts.0.rows",
      pathKind: "structural",
      object: { kind: "Report", name: "SettledReport" },
    })
  })
})

describe("who forms the report", () => {
  const query = { measures: ["closing"] }
  const at = "2025-02-01T10:00:00Z"
  const refusal = (kind: string, name: string) => ({
    code: "command.forbidden",
    object: { kind, name },
  })

  it("7 (a): use without read of the register is a refusal that names the register", async () => {
    const { org, session } = await tenant()
    await move(env.owner, org, [{ period: at, amount: "1" }])
    expect(await table(session, query)).toEqual({ "": ["1.00"] })
    const { user } = await seedMember(env.owner, [org], [USER_ROLE_ID])
    expect(await commandRefusal(form(sessionOf(user), query))).toEqual(
      refusal("AccumulationRegister", "Settled")
    )
  })

  it("7 (b): read of the register without use is a refusal that names the report", async () => {
    const { org } = await tenant()
    await move(env.owner, org, [{ period: at, amount: "1" }])
    const { user } = await seedMember(env.owner, [org], [READER_ROLE_ID])
    const read = await rt.read(sessionOf(user), {
      register: { kind: "AccumulationRegister", name: "Settled" },
      source: "movements",
      count: true,
    })
    expect(read).toEqual({ count: 1 })
    expect(await commandRefusal(form(sessionOf(user), query))).toEqual(
      refusal("Report", "SettledReport")
    )
  })

  // І8: інструмент агента не дає ні прав, ні чисел понад людину.
  it("the tool of an agent gives the numbers of the person, and a refusal without use", async () => {
    const { org, session } = await tenant()
    await move(env.owner, org, [{ period: at, amount: "7" }])
    const other = await tenant()
    await move(env.owner, other.org, [{ period: at, amount: "50" }])
    // Агент зі своїм правом у чужому тенанті діє від імені людини.
    const act = { act: { sub: other.session.sub } }
    const tools = createAgentToolCatalog({ runtime: rt })
    const ref = { kind: "Report", name: "SettledReport" } as const
    const { settings } = tools.describe({ report: ref }).variants[0]!
    const call = (person: SessionClaims) =>
      tools.call({ ...person, ...act }, "report", { report: ref, settings })
    const human = await rt.report(session, { report: REPORT_ID, settings })
    expect(human.parts[0]!.rows[0]!.cells).toEqual([{ value: "7.00" }])
    expect(await call(session)).toMatchObject({
      state: "done",
      data: { parts: human.parts },
    })
    const { user } = await seedMember(env.owner, [org], [READER_ROLE_ID])
    expect(await call(sessionOf(user))).toMatchObject({
      code: "command.forbidden",
      outcome: "ask_user",
      error: refusal("Report", "SettledReport"),
    })
  })

  it("a service user with use forms the report inside its scope, without use it is refused", async () => {
    const [{ org }, other] = [await tenant(), await tenant()]
    await move(env.owner, org, [{ period: at, amount: "1" }])
    await move(env.owner, other.org, [{ period: at, amount: "10" }])
    // Членства в чужому тенанті службовий користувач мати не може: відмовляє
    // правило членства на записі (`service-users.db.test.ts`).
    const service = async (roles: string[]) => {
      const member = randomUUID()
      let user = ""
      await committed(env.owner, async () => {
        user = await serviceUser(env.owner, "system", {
          kind: ORG_KIND_ID,
          scope: org,
          member,
        })
        await inMaintenance(env.owner, async () => {
          await insertRow(env.owner, "org_member", {
            id: member,
            org_id: org,
            user_id: user,
          })
          for (const archetype of roles)
            await insertRow(env.owner, "org_role_assignments", {
              org_id: org,
              subject: member,
              archetype,
            })
        })
      })
      return rt.systemSession(user)
    }
    expect(
      await table(await service([USER_ROLE_ID, READER_ROLE_ID]), query)
    ).toEqual({ "": ["1.00"] })
    expect(
      await commandRefusal(form(await service([READER_ROLE_ID]), query))
    ).toEqual(refusal("Report", "SettledReport"))
  })
})

it("a report past the time of a read is command.timeout", async () => {
  const { session } = await tenant()
  const query = { measures: ["closing"] }
  const usual = rt
  const slow = new pg.Client({ connectionString: env.url })
  await slow.connect()
  try {
    rt = await runtime(env, fromPgPool(env.direct), {
      readStatementTimeoutMs: 1_000,
    })
    expect(await table(session, query)).toEqual({ "": ["0.00"] })
    // Замок тримає оператор чисел довше за його межу.
    await committed(slow, async () => {
      await slow.query("LOCK TABLE public.settled IN ACCESS EXCLUSIVE MODE")
      expect(await commandRefusal(form(session, query))).toEqual({
        code: "command.timeout",
      })
    })
  } finally {
    rt = usual
    await slow.end()
  }
})
