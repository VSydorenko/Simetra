import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
  reportDrillSettings,
  reportFields,
  reportKeyParts,
  type Filter,
  type ReportNode,
  type ReportResult,
  type ReportSettings,
  type SessionClaims,
} from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import {
  ROLE_FILE,
  grant,
  objects,
  role,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { insertRow, newOrganization } from "./read-groups.support"
import {
  KINDS,
  OWN_GOODS_ROLE_ID,
  READER_ROLE_ID,
  REPORT_ID,
  USER_ROLE_ID,
  dayOf,
  heldFlowTarget,
  seedMovements,
  startOf,
  type Dates,
  type Movement,
  type Step,
} from "./report-time.support"
import { seedMember, sessionOf } from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Рядок звіту з кількома полями (спека звітів §5.4 «Кілька полів в одному рядку»).
 * DB, бо рівні, вікно залишку, сітку періодів і межу рахує Postgres, а картки
 * ховає RLS. Еталон числа — пряма сума рухів засіву; які рядки є, каже
 * літеральний перелік.
 */

const REGION_CARDS_ROLE_ID = uuid(55_001)
const REPORT_FILE = "reports/FlowReport/FlowReport.meta.json"
/** Показники, що мають зміст лише в одному сорті чи в одному складі. */
const BOUND = [
  { name: "gradeReceipt", value: "receipt", onlyBy: ["grade"] },
  { name: "gradeClosing", value: "closing", onlyBy: ["grade"] },
  { name: "regionReceipt", value: "receipt", onlyBy: ["region"] },
].map((one, i) => ({
  ...{ id: uuid(55_010 + i), source: "flow", resource: "amount" },
  ...one,
}))
/** Картки складів читач бачить усі, а товарів — лише свої. */
const target = heldFlowTarget((flow) => ({
  ...flow,
  [REPORT_FILE]: {
    ...flow[REPORT_FILE],
    measures: [...(flow[REPORT_FILE]!.measures as unknown[]), ...BOUND],
  },
  [ROLE_FILE("FlowRegionCards")]: role(
    REGION_CARDS_ROLE_ID,
    "FlowRegionCards",
    { scopeKind: "org" },
    { grants: [grant(objects(["Catalog", "Region"]), ["read"], "any")] }
  ),
}))
let url = ""
const login = heldLogin(() => url, "report_pair")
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
const measure = (name: string) =>
  report().measures.find((m) => m.name === name)!.id
const field = (name: string) =>
  name === "period" || name === "recorder"
    ? `${REPORT_ID}#${name}`
    : report().fields.find((f) => f.name === name)!.id

const STEPS: readonly string[] = ["day", "month", "quarter", "year"]
type Name = "region" | "good" | "batch" | "grade" | "recorder" | Step
/** Вузол: поля одного рядка й вузли в ньому. */
interface Node {
  fields: Name[]
  rows?: Node[]
}
const row = (...fields: Name[]) => ({
  fields,
  of: (...rows: Node[]): Node => ({ fields, rows }),
})
const nodesOf = (tree: readonly Node[], where?: Filter): ReportNode[] =>
  tree.map(({ fields: [first, ...more], rows }) => ({
    ...(STEPS.includes(first!)
      ? { field: field("period"), step: first as Step }
      : { field: field(first!) }),
    ...(more.length === 0
      ? {}
      : { with: more.map((name) => ({ field: field(name) })) }),
    ...(where === undefined ? {} : { filters: [{ where }] }),
    ...(rows === undefined ? {} : { rows: nodesOf(rows) }),
  }))

const YEAR: Dates = { from: "2025-01-01", to: "2025-04-30" }
const MEASURES = ["opening", "receipt", "closing"] as const
const settingsOf = (
  rows: Node[],
  {
    cols = [],
    period = YEAR,
    measures = MEASURES,
    where,
    ofRow,
  }: {
    cols?: Node[]
    period?: Dates
    measures?: readonly string[]
    /** Відбір частини й відбір її першого вузла. */
    where?: Filter
    ofRow?: Filter
  } = {}
): ReportSettings => ({
  variant: report().variants[0]!.id,
  ...{ period, measures: measures.map(measure) },
  parts: [
    {
      rows: nodesOf(rows, ofRow),
      ...(cols.length === 0 ? {} : { cols: nodesOf(cols) }),
      ...(where === undefined ? {} : { filters: [{ where }] }),
    },
  ],
})
const run = (session: SessionClaims, settings: ReportSettings) =>
  rt.report(session, { report: REPORT_ID, settings })

/** Тенант із двома складами й товарами; один товар читач не бачить. */
async function world() {
  const org = await newOrganization(env.owner)
  const { user } = await seedMember(
    env.owner,
    [org],
    [USER_ROLE_ID, READER_ROLE_ID, OWN_GOODS_ROLE_ID, REGION_CARDS_ROLE_ID]
  )
  const region = () => insertRow(env.owner, "region", { org_id: org })
  const good = (own: Record<string, unknown>) =>
    insertRow(env.owner, "good", { keeper_id: user, ...own })
  const [r1, r2] = [await region(), await region()]
  const [a, b, hidden] = [
    await good({ grade: 5 }),
    await good({ grade: null }),
    await good({ grade: 7, keeper_id: null }),
  ]
  const grades = new Map([
    [a, "5"],
    [b, "∅"],
    [hidden, "noAccess"],
  ])
  const names = new Map([
    ...([
      [r1, "R1"],
      [r2, "R2"],
      [a, "A"],
      [b, "B"],
      [hidden, "H"],
    ] as const),
  ])
  const movement = (
    day: string,
    cents: number,
    change: Partial<Movement> = {}
  ): Movement => ({
    ...{ org, kind: "Intake", document: randomUUID(), type: "Receipt" },
    ...{ at: `${day}T10:00:00.000Z`, region: r1, good: a, batch: 1 },
    ...{ cents: cents * 100, units: 0, active: true },
    ...change,
  })
  const valueOf = (name: Name, m: Movement): string =>
    STEPS.includes(name)
      ? startOf(dayOf(m.at), name as Step)
      : name === "recorder"
        ? m.document
        : name === "grade"
          ? m.good === null
            ? "∅"
            : grades.get(m.good)!
          : String(m[name as "region"] ?? "∅")
  return {
    ...{ session: sessionOf(user), r1, r2, a, b, hidden },
    ...{ names, movement, valueOf },
  }
}
type World = Awaited<ReturnType<typeof world>>
type Key = ReportResult["parts"][number]["rows"][number]["key"]

const rawOf = (key: Key) =>
  key.map((value) =>
    value.type === "empty"
      ? "∅"
      : value.type === "value"
        ? String(value.value)
        : "id" in value
          ? value.id
          : value.type
  )
const keyOf = ({ names }: World, key: Key) =>
  rawOf(key)
    .map((one) => names.get(one) ?? one.replace(/-01$/, ""))
    .join("/")

const endOf = (start: string, step: Step) => {
  const [year, month] = start.split("-").map(Number) as [number, number]
  const months = { day: 0, month: 1, quarter: 3, year: 12 }[step]
  return new Date(Date.UTC(year, month - 1 + months, 1))
    .toISOString()
    .slice(0, 10)
}

/**
 * Число місця: рухи з його значеннями. Рядок документа стоїть за його найранішим
 * рухом у цьому місці, а залишок — усе, що перед ним.
 */
function numbers(
  { valueOf }: World,
  movements: readonly Movement[],
  place: readonly (readonly [name: Name, value: string])[],
  { from, to }: Dates
) {
  let [start, end] = [from ?? "", "9999"]
  for (const [name, value] of place) {
    if (!STEPS.includes(name)) continue
    if (value > start) start = value
    const next = endOf(value, name as Step)
    if (next < end) end = next
  }
  const document = place.find(([name]) => name === "recorder")?.[1]
  const peers = movements.filter(
    (m) =>
      (to === null || dayOf(m.at) <= to) &&
      dayOf(m.at) < end &&
      place.every(
        ([name, value]) =>
          STEPS.includes(name) ||
          name === "recorder" ||
          valueOf(name, m) === value
      )
  )
  const inside = peers.filter((m) => dayOf(m.at) >= start)
  const at = (id: string) => {
    const own = inside.filter((m) => m.document === id)
    return `${own.map((m) => m.at).sort()[0]} ${KINDS[own[0]!.kind]} ${id}`
  }
  const own = inside.filter(
    (m) => document === undefined || m.document === document
  )
  const total = (
    of: readonly Movement[],
    value = (m: Movement) => (m.type === "Expense" ? -m.cents : m.cents)
  ) => of.reduce((sum, m) => sum + value(m), 0) / 100
  const opening = total([
    ...peers.filter((m) => dayOf(m.at) < start),
    ...(document === undefined
      ? []
      : inside.filter((m) => at(m.document) < at(document))),
  ])
  return {
    opening,
    receipt: total(own, (m) => (m.type === "Receipt" ? m.cents : 0)),
    closing: opening + total(own),
  }
}

/** Поля вузла з місцем `node`, від кореня. */
const fieldsAt = (tree: readonly Node[], node: readonly number[]): Name[] => {
  const [index, ...rest] = node
  if (index === undefined) return []
  const { fields, rows = [] } = tree[index]!
  return [...fields, ...fieldsAt(rows, rest)]
}

/** Кожна клітинка — пряма сума; дає ключі рядків і колонок за порядком показу. */
async function checked(
  of: World,
  movements: readonly Movement[],
  rows: Node[],
  change: { cols?: Node[]; period?: Dates } = {}
) {
  const { cols = [], period = YEAR } = change
  const { parts } = await run(of.session, settingsOf(rows, change))
  const part = parts[0]!
  const wrong: unknown[] = []
  for (const line of part.rows)
    for (const [i, cell] of line.cells.entries()) {
      const { node, path } = part.columns[i]!
      const place = (tree: Node[], at: readonly number[], key: Key) => {
        const values = rawOf(key)
        return fieldsAt(tree, at).map((name, n) => [name, values[n]!] as const)
      }
      const want = numbers(
        of,
        movements,
        [...place(rows, line.node, line.key), ...place(cols, node, path)],
        period
      )
      const name = MEASURES[i % MEASURES.length]!
      const isRight =
        "value" in cell
          ? Number(cell.value) === want[name]
          : cell.missing === "none" && want.receipt === 0 && want[name] === 0
      if (!isRight)
        wrong.push([keyOf(of, line.key), keyOf(of, path), name, cell, want])
    }
  expect(wrong).toEqual([])
  return {
    part,
    rows: part.rows.map(({ key }) => keyOf(of, key)),
    cols: part.columns
      .filter((_, i) => i % MEASURES.length === 0)
      .map(({ path }) => keyOf(of, path)),
  }
}

const MONTHS = ["2025-01", "2025-02", "2025-03", "2025-04"]

// Мутація: рівні ріже за групами — під підсумком стоять і рядки самого товару.
it("a balance grows over the months inside a row of two fields: a good with nothing but a balance, a month without movements", async () => {
  const of = await world()
  const { movement, r2, b } = of
  const moved = [
    movement("2024-12-10", 1),
    movement("2025-02-10", 2),
    movement("2025-04-10", 4, { type: "Expense" }),
    // Лише залишок; разом у товарі — нуль, а в кожного складу свій.
    movement("2024-12-11", 8, { good: b }),
    movement("2024-12-11", 8, { good: b, region: r2, type: "Expense" }),
    movement("2025-03-10", 16, { region: r2 }),
  ]
  await seedMovements(env.owner, moved)
  const { rows, part } = await checked(of, moved, [
    row("good", "region").of(row("month")),
  ])
  // Найглибший період має рядок лише з рухом, а товар із самим залишком — свій.
  expect([...rows].sort()).toEqual([
    "",
    ...["A/R1", "A/R1/2025-02", "A/R1/2025-04"],
    ...["A/R2", "A/R2/2025-03", "B/R1", "B/R2"],
  ])
  // Над ними місяць без рухів є: залишок не нуль.
  const { rows: months } = await checked(of, moved, [
    row("month").of(row("good", "region")),
  ])
  expect([...months].sort()).toEqual([
    "",
    ...MONTHS.flatMap((month) => [
      month,
      `${month}/A/R1`,
      ...(month < "2025-03" ? [] : [`${month}/A/R2`]),
      ...[`${month}/B/R1`, `${month}/B/R2`],
    ]),
  ])
  // Той самий ланцюг: рядок пари — його рядок складу в товарі.
  const chain = await run(
    of.session,
    settingsOf([row("good").of(row("region").of(row("month")))])
  )
  const byKey = (lines: typeof part.rows, least: number) =>
    lines
      .filter(({ key }) => key.length !== least)
      .map(({ key, cells }) => ({ key: keyOf(of, key), cells }))
      .sort((x, y) => (x.key < y.key ? -1 : 1))
  expect(byKey(part.rows, 1)).toEqual(byKey(chain.parts[0]!.rows, 1))
})

// Мутація: вузол місяця беруть за номером його групи — сусіди під ним кінчаються
// кожен на своєму русі.
it("siblings of different width in a month of a row of two fields end at the last movement, in either order", async () => {
  const of = await world()
  const { movement } = of
  const last = { document: randomUUID(), batch: 2 }
  const moved = [
    movement("2024-12-10", 1),
    movement("2025-01-10", 2),
    movement("2025-02-10", 4, { batch: 2 }),
    // Сторно за тим самим ключем: у місячних підсумках цих рухів немає.
    movement("2025-04-10", 8, last),
    movement("2025-04-11", -8, { batch: 2 }),
  ]
  await seedMovements(env.owner, moved)
  const period: Dates = { from: "2025-01-01", to: null }
  const siblings: Node[] = [row("batch"), row("recorder", "batch")]
  const linesOf = async (rows: Node[]) => {
    const { part } = await checked(
      of,
      moved,
      [row("region", "good").of(row("month").of(...rows))],
      { period }
    )
    return part.rows.map(({ node, key, cells }) => ({
      // Сусід — за своїм номером у першому порядку.
      node: [
        ...node.slice(0, 2),
        ...node
          .slice(2)
          .map((at) =>
            siblings.findIndex(({ fields }) => fields === rows[at]!.fields)
          ),
      ].join("."),
      key: keyOf(of, key),
      cells,
    }))
  }
  const one = await linesOf(siblings)
  const other = await linesOf([...siblings].reverse())
  const keysAt = (at: string) =>
    one.flatMap(({ node, key }) => (node === at ? [key] : []))
  expect(keysAt("0")).toEqual(["R1/A"])
  expect(keysAt("0.0")).toEqual(MONTHS.map((month) => `R1/A/${month}`))
  expect(keysAt("0.0.0")).toEqual([
    "R1/A/2025-01/1",
    ...["2025-02", "2025-03", "2025-04"].flatMap((month) => [
      `R1/A/${month}/1`,
      `R1/A/${month}/2`,
    ]),
  ])
  expect(keysAt("0.0.1")).toHaveLength(4)
  const byPlace = (lines: typeof one) =>
    [...lines].sort((x, y) =>
      `${x.node} ${x.key}` < `${y.node} ${y.key}` ? -1 : 1
    )
  expect(byPlace(other)).toEqual(byPlace(one))
})

it("a document beside a field that is no time has the balance of its movements with it, in a part held to it too", async () => {
  const of = await world()
  const { movement, r1, r2 } = of
  const [d1, d2] = [randomUUID(), randomUUID()]
  const at = (day: string, document: string, region: string, cents: number) =>
    movement(day, cents, { document, region })
  const moved = [
    movement("2024-12-10", 1),
    movement("2024-12-10", 2, { region: r2 }),
    at("2025-01-10", d1, r1, 4),
    at("2025-01-10", d1, r2, 8),
    at("2025-02-10", d2, r2, 16),
    at("2025-02-10", d2, r1, 32),
  ]
  await seedMovements(env.owner, moved)
  const tree = [row("recorder", "region")]
  const { part } = await checked(of, moved, tree)
  const [first, second] = [r1, r2].sort() as [string, string]
  expect(part.rows.map(({ key }) => rawOf(key))).toEqual([
    [],
    ...[d1, d2].flatMap((document) => [
      [document, first],
      [document, second],
    ]),
  ])
  const { parts } = await run(
    of.session,
    settingsOf(tree, {
      where: {
        attribute: field("recorder"),
        op: "eq",
        value: { type: "Document.Intake", id: d2 },
      } as Filter,
    })
  )
  const held = parts[0]!.rows.map(({ key, cells }) => [
    keyOf(of, key.slice(1)),
    ...cells.map((cell) => ("value" in cell ? Number(cell.value) : cell)),
  ])
  expect(held[0]).toEqual(["", 15, 48, 63])
  expect(held.slice(1).sort()).toEqual([
    ["R1", 5, 32, 37],
    ["R2", 10, 16, 26],
  ])
})

// Мутація: відбір стоїть на другому полі — непройдене лишає перший ключ, і межа
// лічить тисячі рядків, яких ніхто не бачить.
it("as many rows of two fields as the bound allows are a report, whatever did not pass the filter of the field", async () => {
  const of = await world()
  const { movement, r1, r2 } = of
  const document = randomUUID()
  const rows = (count: number, region: string, first: number) =>
    Array.from({ length: count }, (_, i) =>
      movement("2025-01-10", 1, { region, document, batch: first + i })
    )
  await seedMovements(env.owner, [
    ...rows(9_999, r1, 1),
    ...rows(3_000, r2, 20_000),
  ])
  const settings = settingsOf([row("batch", "region")], {
    measures: ["receipt"],
    ofRow: { attribute: field("region"), op: "eq", value: r1 },
  })
  const { parts } = await run(of.session, settings)
  expect(parts[0]!.rows).toHaveLength(10_000)
  expect(parts[0]!.rows[0]!.cells).toEqual([{ value: "12999.00" }])
  await seedMovements(env.owner, [movement("2025-01-10", 1, { batch: 15_000 })])
  await expect(run(of.session, settings)).rejects.toMatchObject({
    error: { reason: "too-many-groups", path: "settings.parts.0.rows" },
  })
})

// Мутації: одна ознака «не видно» на весь рядок; розшифровка за кожним полем;
// «немає доступу» не відмовляє й за незалежним полем.
it("every field of a row tells its own state to a reader who may not see the card, and only an independent one takes the drill down away", async () => {
  const of = await world()
  const { movement, r2, b, hidden, session } = of
  const moved = [
    movement("2025-01-10", 1),
    movement("2025-01-11", 2, { good: b }),
    movement("2025-01-12", 4, { good: hidden }),
    movement("2025-01-13", 8, { good: hidden, region: r2 }),
    movement("2025-01-14", 16, { good: null }),
  ]
  await seedMovements(env.owner, moved)
  const typesOf = (key: Key) => key.map(({ type }) => type)
  const statesOf = async (...fields: Name[]) => {
    const { part } = await checked(of, moved, [row(...fields)])
    return part.rows
      .slice(1)
      .map(({ key }) => [keyOf(of, key), ...typesOf(key)])
  }
  expect((await statesOf("good", "region")).sort()).toEqual([
    ["A/R1", "ref", "ref"],
    ["B/R1", "ref", "ref"],
    ["H/R1", "hiddenRef", "ref"],
    ["H/R2", "hiddenRef", "ref"],
    ["∅/R1", "empty", "ref"],
  ])
  const byGrade = await statesOf("good", "grade")
  // Сховане стоїть за видимим, а порожнє — останнім.
  expect(byGrade.slice(-2)).toEqual([
    ["H/noAccess", "hiddenRef", "noAccess"],
    ["∅/∅", "empty", "empty"],
  ])
  expect(byGrade.slice(0, -2).sort()).toEqual([
    ["A/5", "ref", "value"],
    ["B/∅", "ref", "empty"],
  ])

  const register = env.catalog.registers!.find(
    (r) => r.id === report().sources[0]!.register
  )!
  const columns = reportFields(report(), register, env.catalog.objects)
  const drillsOf = async (...fields: Name[]) => {
    const tree = [row(...fields)]
    const { applied, parts } = await run(session, settingsOf(tree))
    const drills: Record<string, unknown> = {}
    for (const { node, key, cells } of parts[0]!.rows.slice(1)) {
      const drill = reportDrillSettings({
        ...{ applied, columns, part: 0 },
        key: reportKeyParts(applied.settings.parts[0]!.rows, node, key),
        timezone: env.catalog.timezone,
        measures: report().measures,
        group: { field: field("period"), step: "month" },
      })
      const at = keyOf(of, key)
      if ("refused" in drill) drills[at] = drill.refused.code
      else {
        const { parts: narrowed } = await run(session, drill.settings)
        expect([at, narrowed[0]!.rows[0]!.cells]).toEqual([at, cells])
        drills[at] = "the cell"
      }
    }
    return drills
  }
  expect(await drillsOf("good", "grade")).toEqual({
    "A/5": "the cell",
    "B/∅": "the cell",
    "H/noAccess": "the cell",
    "∅/∅": "the cell",
  })
  expect(await drillsOf("region", "grade")).toEqual({
    "R1/5": "the cell",
    "R1/noAccess": "report.drill-no-access",
    "R1/∅": "the cell",
    "R2/noAccess": "report.drill-no-access",
  })
})

// Мутації: `onlyBy` бачить лише саме поле; поле закріплює й свою основу.
it("a measure that needs the grade has its number where the good is fixed: in the row, in the chain, in the drill down", async () => {
  const of = await world()
  const { movement, r2, a, b, hidden, session } = of
  const moved = [
    movement("2024-12-10", 32),
    movement("2025-01-10", 1),
    movement("2025-02-10", 2, { good: b, region: r2 }),
    movement("2025-03-10", 4, { good: hidden }),
  ]
  await seedMovements(env.owner, moved)
  const measures = BOUND.map(({ name }) => name)
  const linesOf = async (tree: Node[], change = {}) => {
    const { parts } = await run(
      session,
      settingsOf(tree, { measures, ...change })
    )
    return Object.fromEntries(
      parts[0]!.rows.map(({ key, cells }) => [
        keyOf(of, key),
        cells.map((cell) => ("value" in cell ? cell.value : cell.missing)),
      ])
    )
  }
  const no = "notApplicable"
  const total = { "": [no, no, no] }
  const [ofA, ofB, ofHidden] = [
    ["1.00", "33.00", no],
    ["2.00", "2.00", no],
    ["4.00", "4.00", no],
  ]
  // Сорт видного й схованого товару один: число є, хоч самого сорту не сказано.
  expect(await linesOf([row("good")])).toEqual({
    ...{ ...total, A: ofA, B: ofB, H: ofHidden },
  })
  expect(await linesOf([row("good", "grade")])).toEqual({
    ...{ ...total, "A/5": ofA, "B/∅": ofB, "H/noAccess": ofHidden },
  })
  expect(await linesOf([row("good").of(row("grade"))])).toEqual({
    ...{ ...total, A: ofA, B: ofB, H: ofHidden },
    ...{ "A/5": ofA, "B/∅": ofB, "H/noAccess": ofHidden },
  })
  // Склад сорту не каже, а сорт — складу.
  expect(await linesOf([row("region")])).toEqual({
    ...total,
    R1: [no, no, "5.00"],
    R2: [no, no, "2.00"],
  })
  const good = { attribute: field("good"), op: "eq", value: a } as Filter
  expect(await linesOf([row("month")], { where: good })).toEqual({
    "": ofA,
    "2025-01": ofA,
  })
  expect(await linesOf([], { where: { not: good } })).toEqual(total)

  const register = env.catalog.registers!.find(
    (r) => r.id === report().sources[0]!.register
  )!
  const columns = reportFields(report(), register, env.catalog.objects)
  for (const fields of [["good"], ["good", "grade"]] satisfies Name[][]) {
    const { applied, parts } = await run(
      session,
      settingsOf([row(...fields)], { measures })
    )
    for (const { node, key, cells } of parts[0]!.rows.slice(1)) {
      const drill = reportDrillSettings({
        ...{ applied, columns, part: 0 },
        key: reportKeyParts(applied.settings.parts[0]!.rows, node, key),
        timezone: env.catalog.timezone,
        measures: report().measures,
        group: { field: field("period"), step: "month" },
      })
      if ("refused" in drill) throw new Error(drill.refused.message)
      const [first, ...months] = (await run(session, drill.settings)).parts[0]!
        .rows
      expect([keyOf(of, key), first!.cells]).toEqual([keyOf(of, key), cells])
      expect(months).not.toHaveLength(0)
      for (const month of months) expect(month.cells[0]).toHaveProperty("value")
    }
  }
})

it("rows and columns take several fields at once", async () => {
  const of = await world()
  const { movement, r2, b, hidden } = of
  const moved = [
    movement("2024-12-10", 1, { batch: 2 }),
    movement("2025-01-10", 2),
    movement("2025-01-11", 4, { good: b, batch: 2 }),
    movement("2025-02-10", 8, { good: hidden, region: r2 }),
    movement("2025-03-10", 16, { region: r2, batch: null, type: "Expense" }),
  ]
  await seedMovements(env.owner, moved)
  const { rows, cols } = await checked(of, moved, [row("region", "batch")], {
    cols: [row("good", "grade").of(row("month")), row("quarter")],
  })
  expect([...rows].sort()).toEqual(["", "R1/1", "R1/2", "R2/1", "R2/∅"])
  expect(cols.filter((key) => !key.includes("2025")).sort()).toEqual([
    ...["", "A/5", "B/∅", "H/noAccess"],
  ])
})
