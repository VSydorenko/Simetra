import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  reportNodes,
  type Filter,
  type ReportNode,
  type ReportResult,
  type ReportSettings,
  type SessionClaims,
} from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import { insertRow, newOrganization } from "./read-groups.support"
import {
  OWN_GOODS_ROLE_ID,
  READER_ROLE_ID,
  REGION_READER_ROLE_ID,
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
 * Відбір поля звіту (спека звітів §5.4): він звужує рядки цього поля й усе в
 * ньому, а вищі числа лишає. DB, бо ознаку, обрізані ключі, вікно й сітку
 * рахує Postgres. Еталон числа — пряма сума рухів засіву, що пройшли відбори
 * місця; які рядки є, каже літеральний перелік.
 */

const target = heldFlowTarget()
let url = ""
const login = heldLogin(() => url, "report_own")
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
type Name = "region" | "good" | "batch" | "recorder" | Step
/** Умова відбору й те саме над рухом. */
interface Condition {
  where: () => Filter
  passes: (m: Movement) => boolean
}
interface Group {
  name: Name
  own?: Condition
  rows?: Group[]
}
/** Гілка дерева: поля одне в одному; умова — поля, за яким стоїть. */
const branch = (...names: (Name | Condition)[]): Group[] =>
  names.reduceRight<{ inside: Group[]; own?: Condition }>(
    ({ inside, own }, one) =>
      typeof one === "string"
        ? {
            inside: [
              {
                name: one,
                ...(own === undefined ? {} : { own }),
                ...(inside.length === 0 ? {} : { rows: inside }),
              },
            ],
          }
        : { inside, own: one },
    { inside: [] }
  ).inside
const nodesOf = (groups: readonly Group[]): ReportNode[] =>
  groups.map(({ name, own, rows }) => ({
    ...(STEPS.includes(name)
      ? { field: field("period"), step: name as Step }
      : { field: field(name) }),
    ...(own === undefined ? {} : { filters: [{ where: own.where() }] }),
    ...(rows === undefined ? {} : { rows: nodesOf(rows) }),
  }))

const is = (
  name: "region" | "good" | "batch",
  value: string | number
): Condition => ({
  where: () => ({ attribute: field(name), op: "eq", value }),
  passes: (m) => m[name] === value,
})

const YEAR: Dates = { from: "2025-01-01", to: "2025-06-30" }
const OPEN: Dates = { from: "2025-01-01", to: null }
const MEASURES = ["opening", "receipt", "closing"] as const

const valueOf = (name: Name, m: Movement): string =>
  STEPS.includes(name)
    ? startOf(dayOf(m.at), name as Step)
    : name === "recorder"
      ? m.document
      : String(m[name as "region"] ?? "∅")
const endOf = (start: string, step: Step) => {
  const [year, month] = start.split("-").map(Number) as [number, number]
  const months = { day: 0, month: 1, quarter: 3, year: 12 }[step]
  return new Date(Date.UTC(year, month - 1 + months, 1))
    .toISOString()
    .slice(0, 10)
}

/** Число місця: рухи, що пройшли відбори його полів, і поля в його ключі. */
function numbers(
  movements: readonly Movement[],
  place: readonly { group: Group; value: string }[],
  { from, to }: Dates
) {
  const passed = movements.filter(
    (m) =>
      m.active &&
      (to === null || dayOf(m.at) <= to) &&
      place.every(
        ({ group: { name, own }, value }) =>
          own?.passes(m) !== false &&
          (STEPS.includes(name) || valueOf(name, m) === value)
      )
  )
  let [start, end] = [from ?? "", "9999"]
  for (const { group, value } of place) {
    if (!STEPS.includes(group.name)) continue
    if (value > start) start = value
    const next = endOf(value, group.name as Step)
    if (next < end) end = next
  }
  // Місяць поза кварталом: такого місця в часі немає.
  if (start >= end) return { opening: 0, receipt: 0, closing: 0 }
  const net = (m: Movement) => (m.type === "Expense" ? -m.cents : m.cents)
  const total = (of: readonly Movement[], value = net) =>
    of.reduce((sum, m) => sum + value(m), 0) / 100
  const inside = passed.filter((m) => dayOf(m.at) >= start && dayOf(m.at) < end)
  const opening = total(passed.filter((m) => dayOf(m.at) < start))
  return {
    opening,
    receipt: total(inside, (m) => (m.type === "Receipt" ? m.cents : 0)),
    closing: opening + total(inside),
  }
}

const settingsOf = (
  parts: { rows: Group[]; cols?: Group[] }[],
  period: Dates,
  measures: readonly string[] = MEASURES,
  change: Partial<ReportSettings> = {}
): ReportSettings => ({
  variant: report().variants[0]!.id,
  period,
  measures: measures.map(measure),
  parts: parts.map(({ rows, cols = [] }) => ({
    rows: nodesOf(rows),
    ...(cols.length === 0 ? {} : { cols: nodesOf(cols) }),
  })),
  ...change,
})
const run = (session: SessionClaims, settings: ReportSettings) =>
  rt.report(session, { report: REPORT_ID, settings })

/** Тенант зі своїми регіонами, товарами й читачем усього. */
async function world() {
  const org = await newOrganization(env.owner)
  const { user, members } = await seedMember(
    env.owner,
    [org],
    [USER_ROLE_ID, READER_ROLE_ID, OWN_GOODS_ROLE_ID]
  )
  const regions = [
    await insertRow(env.owner, "region", { org_id: org }),
    await insertRow(env.owner, "region", { org_id: org }),
  ] as const
  const good = (own: Record<string, unknown> = {}) =>
    insertRow(env.owner, "good", { keeper_id: user, ...own })
  const [a, b] = [await good(), await good()]
  const names: Record<string, string> = {
    [regions[0]]: "R1",
    [regions[1]]: "R2",
    [a]: "A",
    [b]: "B",
  }
  const movement = (
    day: string,
    cents: number,
    change: Partial<Movement> = {}
  ): Movement => ({
    ...{ org, kind: "Intake", document: randomUUID(), type: "Receipt" },
    ...{ at: `${day}T10:00:00.000Z`, region: regions[0], good: a, batch: 1 },
    ...{ cents: cents * 100, units: 0, active: true },
    ...change,
  })
  return {
    ...{ org, user, member: members[0]!, session: sessionOf(user) },
    ...{ regions, a, b, good, names, movement },
  }
}
type World = Awaited<ReturnType<typeof world>>

const keyOf = (
  { names }: Pick<World, "names">,
  key: ReportResult["parts"][number]["rows"][number]["key"]
) =>
  key
    .map((value) => {
      const text =
        value.type === "empty"
          ? "∅"
          : value.type === "value"
            ? String(value.value)
            : "id" in value
              ? value.id
              : value.type
      return names[text] ?? text.replace(/-01$/, "")
    })
    .join("/")

/**
 * Формує звіт з однією частиною: числа кожної клітинки — прямі суми, клітинка
 * без числа — там, де ні руху, ні залишку немає. Дає ключі рядків і колонок за
 * абеткою: цілі без назви стоять у звіті за випадковим `id`.
 */
async function checked(
  of: Pick<World, "names" | "session">,
  movements: readonly Movement[],
  { rows, cols = [] }: { rows: Group[]; cols?: Group[] },
  period: Dates
) {
  const result = await run(of.session, settingsOf([{ rows, cols }], period))
  const [part] = result.parts
  const chains = (tree: Group[]) =>
    new Map(reportNodes(tree).map((at) => [at.node.join("."), at.chain]))
  const [ofRows, ofCols] = [chains(rows), chains(cols)]
  const raw = (key: typeof part extends undefined ? never : unknown[]) =>
    (key as { type: string; id?: string; value?: unknown }[]).map((value) =>
      value.type === "empty" ? "∅" : String(value.id ?? value.value)
    )
  const wrong: unknown[] = []
  for (const row of part!.rows)
    for (const [i, cell] of row.cells.entries()) {
      const column = part!.columns[i]!
      const at = (chain: Group[] | undefined, key: unknown[]) =>
        raw(key).map((value, level) => ({ group: chain![level]!, value }))
      const want = numbers(
        movements,
        [
          ...at(ofRows.get(row.node.join(".")), row.key),
          ...at(ofCols.get(column.node.join(".")), column.path),
        ],
        period
      )
      const name = MEASURES[i % MEASURES.length]!
      const isRight =
        "value" in cell
          ? Number(cell.value) === want[name]
          : cell.missing === "none" && want.receipt === 0 && want[name] === 0
      if (!isRight)
        wrong.push([
          ...[keyOf(of, row.key), keyOf(of, column.path), name],
          ...[cell, want[name]],
        ])
    }
  expect(wrong).toEqual([])
  return {
    rows: part!.rows.map(({ key }) => keyOf(of, key)).sort(),
    cols: part!.columns
      .filter((_, i) => i % MEASURES.length === 0)
      .map(({ path }) => keyOf(of, path))
      .sort(),
    part: part!,
  }
}

const MONTHS = ["2025-01", "2025-02", "2025-03", "2025-04", "2025-05"]

describe("a filter of a field narrows its rows and all inside, the rows above count everything", () => {
  // Мутація: ознаки немає в ключі вікна — непройдене входить у залишок пройдених.
  it("of a period with a balance, inside a field and above it", async () => {
    const of = await world()
    const { movement, regions, b } = of
    const other = { region: regions[1] }
    const moved = [
      movement("2024-12-05", 3),
      movement("2024-12-06", 7, other),
      movement("2025-01-10", 10),
      movement("2025-02-10", 100, other),
      movement("2025-03-10", 4, { type: "Expense" }),
      movement("2025-01-20", 50, { ...other, good: b }),
    ]
    await seedMovements(env.owner, moved)
    const own = is("region", regions[0])
    const inside = await checked(
      of,
      moved,
      { rows: branch("good", "month", own) },
      YEAR
    )
    expect(inside.rows).toEqual(["", "A", "A/2025-01", "A/2025-03", "B"])
    const above = await checked(
      of,
      moved,
      { rows: branch("month", own, "good") },
      YEAR
    )
    expect(above.rows).toEqual([
      "",
      ...[...MONTHS, "2025-06"].flatMap((month) => [month, `${month}/A`]),
    ])
    // Стан: без відбору місяці мали б і рухи другого регіону.
    const whole = await checked(
      of,
      moved,
      { rows: branch("month", "good") },
      YEAR
    )
    expect(whole.rows).toContain("2025-01/B")
    expect(whole.part.rows[1]!.cells).not.toEqual(above.part.rows[1]!.cells)
  })

  // Мутація: сітка непройдених — кроком самого поля, а не того, що над ним.
  it("a year with nothing but a balance that did not pass has its row; the rows nobody sees are not counted", async () => {
    const of = await world()
    const { movement } = of
    const moved = [movement("1000-02-10", 5, { batch: 2 })]
    await seedMovements(env.owner, moved)
    const period = { from: "1000-01-01", to: "2024-12-31" }
    const { rows } = await checked(
      of,
      moved,
      { rows: branch("year", "month", is("batch", 1), "good") },
      period
    )
    // Місячна сітка дала б понад 12 000 рядків, межа — 10 000.
    expect(rows).toHaveLength(1 + 1025)
    expect(rows.at(-1)).toBe("2024-01")
    expect(rows.filter((key) => key.includes("/"))).toEqual([])
  })

  // Мутація: кінець — за рухами, що пройшли.
  it("an open period ends at the last movement of the part, one that did not pass too", async () => {
    const of = await world()
    const { movement, regions } = of
    const moved = [
      movement("2025-01-10", 10),
      movement("2025-05-10", 5, { region: regions[1] }),
    ]
    await seedMovements(env.owner, moved)
    const month = ["month", is("region", regions[0])] as const
    const inRows = await checked(
      of,
      moved,
      { rows: branch(...month, "good") },
      OPEN
    )
    expect(inRows.rows).toEqual([
      "",
      ...MONTHS.flatMap((one) => [one, `${one}/A`]),
    ])
    const inCols = await checked(
      of,
      moved,
      { rows: branch("good"), cols: branch(...month) },
      OPEN
    )
    expect(inCols.rows).toEqual(["", "A"])
    expect(inCols.cols).toEqual(["", ...MONTHS])
  })

  // Мутація: ознаки в ключі немає — рядок одного руху стає на колонку іншого.
  it("of rows and of columns at once: movements of one side each make no pair", async () => {
    const of = await world()
    const empty = { good: null, region: null }
    const moved = [
      of.movement("2025-01-10", 1, { ...empty, batch: 1 }),
      of.movement("2025-01-11", 2, { ...empty, batch: 2 }),
      of.movement("2025-01-12", 4, { ...empty, batch: null }),
      of.movement("2025-01-13", 8, { batch: 1 }),
      of.movement("2025-01-14", 16, { batch: 2 }),
    ]
    await seedMovements(env.owner, moved)
    const { rows, cols, part } = await checked(
      of,
      moved,
      {
        rows: branch("good", is("batch", 1)),
        cols: branch("region", is("batch", 2)),
      },
      YEAR
    )
    expect(rows).toEqual(["", "A", "∅"])
    expect(cols).toEqual(["", "R1", "∅"])
    // Рух порожнього товару з партією 1 колонки не має, а з партією 2 — рядка.
    expect(part.rows[2]!.cells.slice(3)).toEqual(
      Array.from({ length: 6 }, () => ({ missing: "none" }))
    )
  })

  // Мутація: внутрішня ознака не зважає на зовнішню.
  it("of a field inside another filtered one: a movement may pass the outer alone", async () => {
    const of = await world()
    const { movement, regions, b } = of
    const [second, other] = [{ batch: 2 }, { region: regions[1] }]
    const moved = [
      movement("2025-01-10", 1),
      movement("2025-01-11", 2, { good: b }),
      movement("2025-01-12", 4, second),
      movement("2025-01-13", 8, { ...second, ...other }),
      movement("2025-01-14", 16, other),
      movement("2024-12-14", 32, { ...other, good: b }),
    ]
    await seedMovements(env.owner, moved)
    const { rows } = await checked(
      of,
      moved,
      {
        rows: branch(
          ...(["region", is("batch", 1)] as const),
          ...(["good", is("good", of.a), "month"] as const)
        ),
      },
      YEAR
    )
    expect(rows).toEqual([
      ...["", "R1", "R1/A", "R1/A/2025-01"],
      ...["R2", "R2/A", "R2/A/2025-01"],
    ])
  })

  // Мутація: `IS TRUE` замінено запереченням «ні» — приховане проходить.
  it("by a field through a reference the reader may not see: neither the condition nor its negation passes", async () => {
    const of = await world()
    const [five, seven, hidden] = [
      await of.good({ grade: 5 }),
      await of.good({ grade: 7 }),
      await of.good({ grade: 5, keeper_id: null }),
    ]
    const none = await of.good()
    const moved = [five, seven, hidden, none, null].map((good, i) =>
      of.movement("2025-01-10", 2 ** i, { good, batch: i })
    )
    await seedMovements(env.owner, moved)
    const grade = { attribute: field("grade"), op: "eq" as const, value: 5 }
    const by = (where: Filter, ...goods: (string | null)[]): Condition => ({
      where: () => where,
      passes: (m) => goods.includes(m.good),
    })
    for (const [own, batches] of [
      [by(grade, five), ["0"]],
      [by({ not: grade }, seven), ["1"]],
      [by({ attribute: field("grade"), op: "isNull" }, none, null), ["3", "4"]],
    ] as const) {
      const { rows, cols } = await checked(
        of,
        moved,
        { rows: branch("region", "batch", own), cols: branch("month", own) },
        YEAR
      )
      expect(rows.slice(1)).toEqual([
        "R1",
        ...batches.map((one) => `R1/${one}`),
      ])
      expect(cols).toEqual(["", ...MONTHS, "2025-06"])
    }
  })

  // Мутація: рядкам, що не пройшли, сітка теж дописує місяці їхнього кварталу.
  it("of a period in rows across periods in columns: a month where only the rest moved has no row", async () => {
    const of = await world()
    const moved = [
      of.movement("2024-12-10", 1),
      of.movement("2025-02-10", 2),
      of.movement("2025-01-10", 4, { batch: 2 }),
    ]
    await seedMovements(env.owner, moved)
    const { rows, cols } = await checked(
      of,
      moved,
      {
        rows: branch("good", "month", is("batch", 1)),
        cols: branch("quarter"),
      },
      YEAR
    )
    expect(rows).toEqual(["", "A", "A/2025-02"])
    expect(cols).toEqual(["", "2025-01", "2025-04"])
  })

  // Мутації: рядок, який не пройшов, згортають за його власними ключами чи
  // місяцем; внутрішню ознаку судять без зовнішньої, і місяць лишається.
  it("a row above is there with a shown row under it or with numbers of its own", async () => {
    const of = await world()
    const { movement, regions, b } = of
    const third = await insertRow(env.owner, "region", { org_id: of.org })
    const fourth = await insertRow(env.owner, "region", { org_id: of.org })
    of.names[third] = "R3"
    const at = "2025-01-10"
    const moved = [
      // Пройшло +5, не пройшло −5.
      movement(at, 5),
      movement(at, -5, { batch: 2 }),
      // Обидва не пройшли й дають нуль.
      movement(at, 5, { region: regions[1], batch: 2 }),
      movement(at, -5, { region: regions[1], batch: 2, good: b }),
      // Не пройшло, але число є.
      movement(at, 3, { region: third, batch: 2 }),
      // Не пройшли й дають нуль за різні місяці.
      movement(at, 9, { region: fourth, batch: 2 }),
      movement("2025-02-10", -9, { region: fourth, batch: 2 }),
    ]
    await seedMovements(env.owner, moved)
    const { rows } = await checked(
      of,
      moved,
      { rows: branch("region", "good", is("batch", 1)) },
      YEAR
    )
    expect(rows).toEqual(["", "R1", "R1/A", "R3"])
    const passed = is("batch", 1)
    for (const tree of [
      branch("region", "month", passed),
      branch("region", "good", passed, "month", is("good", of.a)),
    ])
      expect(
        (await checked(of, moved, { rows: tree }, YEAR)).rows.filter(
          (key) => !key.includes("/")
        )
      ).toEqual(["", "R1", "R3"])
  })

  // Мутація: документ і момент непройдених спорожнено.
  it("a part held to a document it does not touch keeps the balance before it", async () => {
    const of = await world()
    const { movement, b } = of
    const document = randomUUID()
    const moved = [
      movement("2024-12-10", 1),
      movement("2025-01-10", 2),
      movement("2025-01-11", 4, { good: b }),
      movement("2025-02-10", 8, { good: b, document }),
      movement("2025-03-10", 16),
      movement("2025-03-11", 32, { good: b }),
    ]
    await seedMovements(env.owner, moved)
    const settings = settingsOf(
      [
        { rows: branch("region", "good", is("good", of.a)) },
        { rows: branch("region", "good", is("good", b)) },
      ],
      YEAR,
      MEASURES,
      {
        filters: [
          {
            where: {
              ...{ attribute: field("recorder"), op: "eq" },
              value: { type: "Document.Intake", id: document },
            },
          },
        ],
      }
    )
    const { parts } = await run(of.session, settings)
    const cells = (opening: string, receipt: string, closing: string) =>
      [opening, receipt, closing].map((value) => ({ value }))
    const linesOf = ({ rows }: ReportResult["parts"][number]) =>
      rows.map(({ key, cells: own }) => [keyOf(of, key), own])
    // До документа: 1 + 2 + 4; сам він — 8 іншого товару.
    const all = cells("7.00", "8.00", "15.00")
    expect(parts.map(linesOf)).toEqual([
      [
        ...[
          ["", all],
          ["R1", all],
        ],
        ["R1/A", cells("3.00", "0.00", "3.00")],
      ],
      [
        ...[
          ["", all],
          ["R1", all],
        ],
        ["R1/B", cells("4.00", "8.00", "12.00")],
      ],
    ])
  })

  // Мутація: непройдене лишає свої ключі, і межа лічить невидимі рядки.
  it("as many rows as the bound allows are a report, whatever did not pass", async () => {
    const of = await world()
    const { movement, regions } = of
    const shown = 9_997
    const document = randomUUID()
    const rows = (count: number, region: string, first: number) =>
      Array.from({ length: count }, (_, i) =>
        movement("2025-01-10", 1, { region, document, batch: first + i })
      )
    const moved = [...rows(shown, regions[0], 1), ...rows(3_000, regions[1], 1)]
    await seedMovements(env.owner, moved)
    const settings = settingsOf(
      [{ rows: branch("region", "batch", is("region", regions[0])) }],
      YEAR,
      ["receipt"]
    )
    const { parts } = await run(of.session, settings)
    // Підсумок, два регіони й партії першого.
    expect(parts[0]!.rows).toHaveLength(10_000)
    await seedMovements(env.owner, [
      movement("2025-01-10", 1, { batch: 20_000 }),
    ])
    await expect(run(of.session, settings)).rejects.toMatchObject({
      error: { reason: "too-many-groups" },
    })
  })

  // Мутація: у спільний рядок іде лише те, що пройшло відбір сусіда.
  it("two siblings with filters of their own leave one row above them, in either order", async () => {
    const of = await world()
    const { movement, regions, b } = of
    const moved = [
      movement("2024-12-10", 1),
      movement("2025-01-10", 2, { batch: 2 }),
      movement("2025-02-10", 4, { good: b }),
      movement("2025-02-11", 8, { good: b, region: regions[1], batch: 2 }),
    ]
    await seedMovements(env.owner, moved)
    const siblings = [
      ...branch("good", is("batch", 1)),
      ...branch("month", is("good", b), "batch"),
    ]
    const regionsOf = async (rows: Group[]) => {
      const { part, rows: keys } = await checked(
        of,
        moved,
        { rows: [{ name: "region", rows }] },
        OPEN
      )
      expect(keys).toHaveLength(9)
      return part.rows.filter(({ key }) => key.length < 2)
    }
    const one = await regionsOf(siblings)
    expect(one).toHaveLength(3)
    expect(await regionsOf([...siblings].reverse())).toEqual(one)
  })
})

it("a reader by a dimension sees the sums and the filters of its own rows", async () => {
  const of = await world()
  const { movement, regions, b } = of
  const { user, members } = await seedMember(
    env.owner,
    [of.org],
    [USER_ROLE_ID, REGION_READER_ROLE_ID]
  )
  await env.owner.query(
    "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
    [of.org, members[0], regions[0]]
  )
  const other = { region: regions[1] }
  const moved = [
    movement("2025-01-10", 1),
    movement("2025-01-11", 2, { good: b }),
    movement("2025-02-10", 4, other),
    movement("2025-03-10", 8, { ...other, good: b }),
  ]
  await seedMovements(env.owner, moved)
  const { rows } = await checked(
    { ...of, session: sessionOf(user) },
    moved.filter((m) => m.region === regions[0]),
    { rows: branch("month", "good", { ...is("region", regions[1]) }) },
    OPEN
  )
  expect(rows).toEqual(["", "2025-01"])
})
