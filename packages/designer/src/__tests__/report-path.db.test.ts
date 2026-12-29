import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  reportDrillSettings,
  reportFieldColumns,
  reportKeyParts,
  type Filter,
  type ReportResult,
  type ReportSettings,
  type SessionClaims,
} from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import { nested } from "../../../simetra/src/model/__tests__/report-tree"
import { insertRow, newOrganization } from "./read-groups.support"
import {
  OWN_GOODS_ROLE_ID,
  READER_ROLE_ID,
  REGION_READER_ROLE_ID,
  REPORT_ID,
  USER_ROLE_ID,
  expectedSheet,
  generator,
  heldFlowTarget,
  seedMovements,
  type Dates,
  type Group,
  type Movement,
  type Step,
} from "./report-time.support"
import { seedMember, seedUnderMaintenance, sessionOf } from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Поле звіту через посилання (спека звітів §5.4): група й відбір за реквізитом
 * товару. DB, бо рядок довідника відкриває RLS читача, а згортання, сітку й
 * залишок за ключем групи рахує Postgres. Еталон — ті самі рухи, де товар
 * заміщено значенням його реквізиту, яким його бачить читач.
 */

const target = heldFlowTarget()
let url = ""
const login = heldLogin(() => url, "report_path")
let env: Env
let rt: CommandRuntime

const EMPTY = "∅"
const HIDDEN = "немає доступу"
/** Перший місяць — без рухів, як і травень: там стоїть лише залишок. */
const PERIOD: Dates = { from: "2025-01-10", to: "2025-06-20" }
const NAMES = ["opening", "receipt", "expense", "closing"] as const

interface Good {
  id: string
  family: string | null
  grade: number | null
  isSeen: boolean
}

let families: [string, string]
let regions: [string, string]
let goods: Good[]
let movements: Movement[]
let sessions: Record<"full" | "narrow" | "blind", SessionClaims>

const report = () => env.catalog.reports!.find((r) => r.id === REPORT_ID)!
const field = (name: string) =>
  name === "period" || name === "recorder"
    ? `${REPORT_ID}#${name}`
    : report().fields.find((f) => f.name === name)!.id
const measure = (name: string) =>
  report().measures.find((m) => m.name === name)!.id

const STEPS = ["day", "month", "quarter", "year"]
const groupOf = (name: string) =>
  STEPS.includes(name)
    ? { field: field("period"), step: name as Step }
    : { field: field(name) }
/** Гілка дерева: кожна група — усередині попередньої. */
const branchOf = (names: string[]) => nested(...names.map(groupOf))

interface Query {
  rows: string[]
  cols?: string[]
  measures?: readonly string[]
  where?: Filter
  period?: Dates
}
const settingsOf = ({
  rows,
  cols,
  measures = NAMES,
  where,
  period = PERIOD,
}: Query): ReportSettings => ({
  variant: report().variants[0]!.id,
  period,
  parts: [
    {
      rows: branchOf(rows),
      ...(cols === undefined ? {} : { cols: branchOf(cols) }),
    },
  ],
  measures: measures.map(measure),
  ...(where === undefined ? {} : { filters: [{ where }] }),
})
const run = (session: SessionClaims, settings: ReportSettings) =>
  rt.report(session, { report: REPORT_ID, settings })

type Part = ReportResult["parts"][number]
type Key = Part["rows"][number]["key"]
const textOf = (key: Key) =>
  key.map((value) =>
    value.type === "empty"
      ? EMPTY
      : value.type === "noAccess"
        ? HIDDEN
        : value.type === "value"
          ? String(value.value)
          : value.id
  )

/** Ключ рядка першої частини з його полями. */
const keyOf = (
  { applied }: ReportResult,
  { node, key }: Part["rows"][number]
) => reportKeyParts(applied.settings.parts[0]!.rows, node, key)

/** Клітинки частини: `рядок / колонка показник` → число чи причина. */
function cellsOf({ columns, rows }: Part): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { key, cells } of rows)
    for (const [i, cell] of cells.entries()) {
      const { path, measure: id } = columns[i]!
      const { name } = report().measures.find((m) => m.id === id)!
      const at = `${textOf(key).join("|")} / ${textOf(path).join("|")} ${name}`
      if (Object.hasOwn(out, at)) throw new Error(`a cell repeats: ${at}`)
      out[at] = "value" in cell ? cell.value : `?${cell.missing}`
    }
  return out
}

const columnsOf = () =>
  reportFieldColumns(
    report(),
    env.catalog.registers!.find((r) => r.id === report().sources[0]!.register)!,
    env.catalog.objects
  )

/** Рухи, де товар — значення `of`, яке бачить читач. */
const through = (
  of: "family" | "grade",
  reader: keyof typeof sessions,
  from = seen(reader)
): Movement[] =>
  from.map((m) => {
    const good = goods.find(({ id }) => id === m.good)
    const value =
      good === undefined
        ? null
        : good.isSeen && reader !== "blind"
          ? good[of]
          : HIDDEN
    return { ...m, good: value === null ? null : String(value) }
  })
const seen = (reader: keyof typeof sessions) =>
  reader === "narrow"
    ? movements.filter((m) => m.region === regions[0])
    : movements

const oracleGroup = (name: string): Group =>
  STEPS.includes(name)
    ? { field: "period", step: name as Step }
    : {
        field: (["family", "grade"].includes(name)
          ? "good"
          : name) as Group["field"],
      }
function expected(
  of: readonly Movement[],
  { rows, cols = [], measures = NAMES, period = PERIOD }: Query
): Record<string, string> {
  const sheet = expectedSheet(
    of,
    rows.map(oracleGroup),
    cols.map(oracleGroup),
    period,
    measures.some((name) => ["opening", "closing"].includes(name))
  )
  return Object.fromEntries(
    sheet.rows.flatMap((row) =>
      sheet.cols.flatMap((col) => {
        const cells = sheet.cell(row, col)
        return measures.map((name) => [
          `${row.join("|")} / ${col.join("|")} ${name}`,
          cells[name as keyof typeof cells],
        ])
      })
    )
  )
}

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  rt = await runtime(env, fromPgPool(env.direct))

  const { owner } = env
  const org = await newOrganization(owner)
  // Другий скоуп читач читає, а звіту в ньому не відкриває.
  const other = await newOrganization(owner)
  const newRegion = (of: string) => insertRow(owner, "region", { org_id: of })
  regions = [await newRegion(org), await newRegion(org)]
  const foreign = await newRegion(other)

  const member = (roles: string[]) =>
    seedMember(owner, [org], [USER_ROLE_ID, ...roles])
  const full = await member([READER_ROLE_ID, OWN_GOODS_ROLE_ID])
  const narrow = await member([REGION_READER_ROLE_ID, OWN_GOODS_ROLE_ID])
  // Без права на товари взагалі.
  const blind = await member([READER_ROLE_ID])
  await owner.query(
    "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
    [org, narrow.members[0], regions[0]]
  )
  await seedUnderMaintenance(owner, async () => {
    for (const { user } of [full, narrow]) {
      const id = await insertRow(owner, "org_member", {
        org_id: other,
        user_id: user,
      })
      await insertRow(owner, "org_role_assignments", {
        org_id: other,
        subject: id,
        archetype: READER_ROLE_ID,
      })
    }
  })
  sessions = {
    full: sessionOf(full.user),
    narrow: sessionOf(narrow.user),
    blind: sessionOf(blind.user),
  }

  const good = async (
    isSeen: boolean,
    family: string | null,
    grade: number | null
  ): Promise<Good> => ({
    ...{ isSeen, family, grade },
    id: await insertRow(owner, "good", {
      parent_id: family,
      grade,
      ...(isSeen ? { keeper_id: full.user, helper_id: narrow.user } : {}),
    }),
  })
  // Самих груп читач не бачить: група за ними — `hiddenRef`, а не «немає
  // доступу».
  families = [
    (await good(false, null, null)).id,
    (await good(false, null, null)).id,
  ]
  goods = [
    await good(true, families[0], 1),
    await good(true, families[0], 2),
    await good(true, families[1], 1),
    await good(true, null, null),
    // Приховані — у різних групах.
    await good(false, families[0], 1),
    await good(false, families[1], 7),
  ]

  const below = generator(1417)
  const pick = <T>(of: readonly T[]) => of[below(of.length)]!
  const days = ["2024-12-05", "2025-02-03", "2025-02-20", "2025-03-11"]
  const at = (day: string) => `${day}T1${below(9)}:00:00.000Z`
  movements = Array.from({ length: 90 }, () => ({
    org,
    kind: "Intake" as const,
    document: randomUUID(),
    at: at(pick([...days, "2025-04-02", "2025-06-01"])),
    type: below(5) < 3 ? ("Receipt" as const) : ("Expense" as const),
    region: pick(regions),
    good: pick([...goods.map(({ id }) => id), null]),
    batch: pick([1, 2, null]),
    cents: 1 + below(9_000),
    units: 1 + below(20),
    active: true,
  }))
  await seedMovements(owner, [
    ...movements,
    { ...movements[0]!, org: other, region: foreign, document: randomUUID() },
  ])
}, 120_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

const READERS = ["full", "narrow", "blind"] as const

describe("groups by an attribute of the target", () => {
  it("the seed has the states the cases are about", () => {
    for (const reader of READERS) {
      const values = new Set(
        through("family", reader).map((m) => m.good ?? EMPTY)
      )
      expect(values).toEqual(
        new Set(
          reader === "blind" ? [EMPTY, HIDDEN] : [EMPTY, HIDDEN, ...families]
        )
      )
    }
    // Одну групу «немає доступу» складають товари різних груп.
    const hidden = goods.filter(({ isSeen }) => !isSeen)
    expect(new Set(hidden.map(({ family }) => family)).size).toBe(2)
    expect(movements.some((m) => m.at.startsWith("2025-05"))).toBe(false)
  })

  // Мутації: ознака поза ключем (групи «порожньо» й «немає доступу» злито);
  // ознака поза розділом сітки чи вікна; згортання до з'єднання в `LIMIT`;
  // внутрішнє з'єднання (число невидимого товару зникло).
  it.each<[string, string[], string[] | undefined]>([
    ["family × month", ["family"], ["month"]],
    ["month × family", ["month"], ["family"]],
    ["family, month", ["family", "month"], undefined],
    ["month, family", ["month", "family"], undefined],
    ["grade, region × quarter", ["grade", "region"], ["quarter"]],
  ])(
    "%s: the balance of the movements, for every reader",
    async (_, rows, cols) => {
      const query: Query = { rows, ...(cols === undefined ? {} : { cols }) }
      const of = rows.includes("grade") ? "grade" : "family"
      for (const reader of READERS) {
        const { parts } = await run(sessions[reader], settingsOf(query))
        expect(cellsOf(parts[0]!), reader).toEqual(
          expected(through(of, reader), query)
        )
      }
    }
  )

  it("a hidden row has no name of its own, an empty one is another group", async () => {
    const { parts } = await run(sessions.full, settingsOf({ rows: ["family"] }))
    const values = parts[0]!.rows.flatMap(({ key }) => key)
    // Порядок: сховані посилання, за ними група без значення; порожнє — там, де
    // його тримає список.
    expect(values).toEqual([
      ...[...families].sort().map((id) => ({
        type: "hiddenRef",
        ref: { kind: "Catalog", name: "Good" },
        id,
      })),
      { type: "noAccess" },
      { type: "empty" },
    ])
  })

  it("two groups through one dimension and the dimension itself", async () => {
    const { parts } = await run(
      sessions.full,
      settingsOf({ rows: ["family", "grade", "good"], measures: ["closing"] })
    )
    const found = cellsOf(parts[0]!)
    const until = movements.filter((m) => m.at < "2025-06-20")
    for (const { id, family, grade, isSeen } of goods) {
      const cents = until
        .filter((m) => m.good === id)
        .reduce((n, m) => n + (m.type === "Expense" ? -m.cents : m.cents), 0)
      const key = isSeen
        ? [family ?? EMPTY, grade ?? EMPTY, id]
        : [HIDDEN, HIDDEN, id]
      expect(Number(found[`${key.join("|")} /  closing`])).toBe(cents / 100)
    }
  })

  // Мутація: шлях лише в першій частині чи лише в рядках.
  it("the field in the columns of the second part", async () => {
    const own: Query = { rows: ["region"], cols: ["family"] }
    const { parts } = await run(sessions.narrow, {
      ...settingsOf({ rows: ["batch"] }),
      parts: [
        ...settingsOf({ rows: ["batch"] }).parts,
        ...settingsOf(own).parts,
      ],
    })
    expect(cellsOf(parts[1]!)).toEqual(
      expected(through("family", "narrow"), own)
    )
  })
})

// DB, бо показник відбору, якого частина не показує, рахує той самий оператор: з
// ним у частині самих оборотів з'являються залишок і рядки без рухів.
describe("filters by a measure", () => {
  const over = (name: string, bound: number) => ({
    where: {
      attribute: measure(name),
      op: "gt" as const,
      value: String(bound),
    },
  })
  const rowAt = (at: string) => at.slice(0, at.indexOf(" / "))
  const nameAt = (at: string) => at.slice(at.lastIndexOf(" ") + 1)
  /** Клітинки еталона в рядках, які лишає «показник > межа» за підсумком рядка. */
  const shownOf = (
    cells: Record<string, string>,
    name: string,
    bound: number,
    measures: readonly string[] = NAMES
  ) => {
    const passed = Object.entries(cells)
      .filter(([at, value]) => at.endsWith(` /  ${name}`) && +value > bound)
      .map(([at]) => rowAt(at))
    return Object.fromEntries(
      Object.entries(cells).filter(
        ([at]) =>
          measures.includes(nameAt(at)) &&
          (rowAt(at) === "" ||
            passed.some(
              (row) => row === rowAt(at) || row.startsWith(`${rowAt(at)}|`)
            ))
      )
    )
  }
  const rowsOf = (cells: Record<string, string>) =>
    new Set(Object.keys(cells).map(rowAt))

  // Мутації: батька судить лише його число; підсумок рахується з показаних.
  it("a parent stands over a shown child, the totals stay, a filter by the group holds before", async () => {
    const query: Query = { rows: ["family", "month"] }
    const groups = {
      attribute: field("family"),
      op: "in" as const,
      value: families,
    }
    const all = expected(
      through("family", "full").filter((m) => families.includes(m.good ?? "")),
      query
    )
    const closing = (row: string) => Number(all[`${row} /  closing`])
    // Межа — число батька, під яким є більший місяць.
    const parent = families.find((family) =>
      [...rowsOf(all)].some(
        (row) => row.startsWith(`${family}|`) && closing(row) > closing(family)
      )
    )!
    expect(parent).toBeDefined()
    const wanted = shownOf(all, "closing", closing(parent))
    expect(rowsOf(wanted)).toContain(parent)
    expect(rowsOf(wanted).size).toBeLessThan(rowsOf(all).size)

    const result = await run(sessions.full, {
      ...settingsOf(query),
      filters: [over("closing", closing(parent)), { where: groups }],
    })
    expect(cellsOf(result.parts[0]!)).toEqual(wanted)

    // Розшифровка батька — усі його рухи, а не лише показані місяці.
    const row = result.parts[0]!.rows.find(
      ({ key }) => textOf(key).join("|") === parent
    )!
    const drill = reportDrillSettings({
      applied: result.applied,
      timezone: env.catalog.timezone,
      columns: columnsOf(),
      ...{ key: keyOf(result, row), part: 0, group: { field: field("good") } },
      measures: report().measures,
    })
    if ("refused" in drill) throw new Error(drill.refused.message)
    const [total] = (await run(sessions.full, drill.settings)).parts[0]!.rows
    expect(total!.cells).toEqual(row.cells)
  })

  // Мутації: показника відбору оператор не рахує; відбір діє лише в першій
  // частині; колонки — лише з показаних рядків.
  it("a balance no column shows filters a part of turnovers, and every part of the report", async () => {
    const table: Query = { rows: ["family"], cols: ["month"] }
    const list: Query = { rows: ["region", "family"] }
    const sheets = [table, list].map((query) =>
      expected(through("family", "full"), query)
    )
    const totals = Object.entries(sheets[0]!)
      .filter(([at]) => at.endsWith(" /  closing") && rowAt(at) !== "")
      .map(([, value]) => Number(value))
      .sort((a, b) => a - b)
    const bound = totals[Math.floor(totals.length / 2) - 1]!
    const { parts } = await run(sessions.full, {
      ...settingsOf(table),
      parts: [
        { ...settingsOf(table).parts[0]!, measures: [measure("receipt")] },
        settingsOf(list).parts[0]!,
      ],
      filters: [over("closing", bound)],
    })
    const wanted = [
      shownOf(sheets[0]!, "closing", bound, ["receipt"]),
      shownOf(sheets[1]!, "closing", bound),
    ]
    wanted.forEach((cells, i) => {
      expect(rowsOf(cells).size).toBeGreaterThan(1)
      expect(rowsOf(cells).size).toBeLessThan(rowsOf(sheets[i]!).size)
      expect(cellsOf(parts[i]!), `part ${i}`).toEqual(cells)
    })
  })

  it("a row whose total column has no balance passes no condition on it", async () => {
    const query: Query = {
      rows: ["recorder"],
      cols: ["family"],
      measures: ["receipt", "closing"],
    }
    const rows = async (...filters: ReturnType<typeof over>[]) =>
      cellsOf(
        (
          await run(sessions.full, {
            ...settingsOf(query),
            ...(filters.length === 0 ? {} : { filters }),
          })
        ).parts[0]!
      )
    const all = await rows()
    const documents = [...rowsOf(all)].filter((row) => row !== "")
    expect(documents.length).toBeGreaterThan(1)
    for (const row of documents)
      expect(all[`${row} /  closing`]).toBe("?notApplicable")
    // Межа нижча за будь-яке число.
    expect(rowsOf(await rows(over("closing", -1e9)))).toEqual(new Set([""]))
    expect(await rows(over("receipt", 0))).toEqual(
      shownOf(all, "receipt", 0, ["receipt", "closing"])
    )
  })
})

describe("filters by an attribute of the target", () => {
  /** Умова над рухом; `null` — рядка товару читач не бачить. */
  type Judge = (family: string | null) => boolean
  const leaf = (op: string, value?: unknown) =>
    ({
      attribute: field("family"),
      op,
      ...(value === undefined ? {} : { value }),
    }) as Filter

  // Мутації: лист без ознаки; умова до згортання; `or` розбито на гілки.
  it("a row the reader may not see passes no condition about it, not even a negated one", async () => {
    const cases: [string, Filter, Judge, ((m: Movement) => boolean)?][] = [
      ["eq", leaf("eq", families[0]), (f) => f === families[0]],
      ["in", leaf("in", families), (f) => f !== null],
      // Порожнє не дорівнює й не «не дорівнює», як в усіх читаннях.
      ["ne", leaf("ne", families[0]), (f) => f === families[1]],
      ["isNull", leaf("isNull"), (f) => f === null],
      ["not isNull", { not: leaf("isNull") }, (f) => f !== null],
      ["not eq", { not: leaf("eq", families[0]) }, (f) => f === families[1]],
      [
        "or by another field",
        {
          or: [
            leaf("eq", families[0]),
            { attribute: field("batch"), op: "eq", value: 2 },
          ],
        },
        (f) => f === families[0],
        (m) => m.batch === 2,
      ],
      [
        "and with a condition of the register",
        {
          and: [
            { attribute: field("region"), op: "eq", value: "" },
            { not: leaf("eq", families[0]) },
          ],
        },
        (f) => f === families[1],
      ],
    ]
    const query: Query = { rows: ["family"], cols: ["month"] }
    for (const [name, where, judge, other] of cases) {
      const inRegion = "and" in where
      if (inRegion) Object.assign(where.and[0]!, { value: regions[0] })
      for (const reader of READERS) {
        const all = seen(reader)
        const own = through("family", reader)
        const passed = own.filter(
          (m, i) =>
            (!inRegion || all[i]!.region === regions[0]) &&
            ((m.good !== HIDDEN && judge(m.good)) || other?.(m) === true)
        )
        const { parts } = await run(
          sessions[reader],
          settingsOf({ ...query, where })
        )
        expect(cellsOf(parts[0]!), `${name}, ${reader}`).toEqual(
          expected(passed, query)
        )
      }
    }
  })

  it("isNull gives exactly the empty group", async () => {
    const list = async (where?: Filter) =>
      (
        await run(
          sessions.full,
          settingsOf({
            rows: ["family"],
            ...(where === undefined ? {} : { where }),
          })
        )
      ).parts[0]!.rows
    const all = await list()
    const [total, own, ...rest] = await list(leaf("isNull"))
    expect(rest).toEqual([])
    expect(own).toEqual(all.find(({ key }) => key[0]?.type === "empty"))
    expect(total!.cells).toEqual(own!.cells)
  })

  // Мутація: у читанні моменту документа — відбір звіту. Кейс дописує рухи, тож
  // еталон засіву після нього не годиться: він останній з тих, що звіряють
  // числа.
  it("the document of the filter stands in time by all its movements, whatever the other filters", async () => {
    const [held, neighbour] = [randomUUID(), randomUUID()]
    const [inside, outside] = [goods[0]!.id, goods[2]!.id]
    const batch = 77
    const move = (
      document: string,
      day: string,
      good: string,
      cents: number
    ): Movement => ({
      ...movements[0]!,
      ...{ document, good, cents, batch, units: 1, type: "Receipt" },
      at: `2025-03-${day}T10:00:00.000Z`,
    })
    // Перший рух документа — за товаром поза відбором: за ним документ стоїть
    // перед сусідом, а за самим відібраним рухом стояв би після нього.
    await seedMovements(env.owner, [
      move(held, "01", outside, 100),
      move(neighbour, "02", inside, 1_000),
      move(held, "03", inside, 10_000),
    ])
    const only: Filter = { attribute: field("batch"), op: "eq", value: batch }
    const { parts } = await run(
      sessions.full,
      settingsOf({
        rows: ["family"],
        where: {
          and: [
            only,
            leaf("eq", families[0]),
            {
              attribute: field("recorder"),
              op: "eq",
              value: { type: "Document.Intake", id: held },
            },
          ],
        },
      })
    )
    expect(cellsOf(parts[0]!)).toMatchObject({
      " /  opening": "0.00",
      " /  receipt": "100.00",
      " /  closing": "100.00",
    })
    // Документ під `or` поруч із полем через посилання — лише в оборотах.
    const either = await run(
      sessions.full,
      settingsOf({
        rows: ["family"],
        measures: ["receipt"],
        where: {
          and: [
            only,
            {
              or: [
                leaf("eq", families[1]),
                {
                  attribute: field("recorder"),
                  op: "eq",
                  value: { type: "Document.Intake", id: neighbour },
                },
              ],
            },
          ],
        },
      })
    )
    expect(cellsOf(either.parts[0]!)).toEqual({
      " /  receipt": "11.00",
      [`${families[0]} /  receipt`]: "10.00",
      [`${families[1]} /  receipt`]: "1.00",
    })
  })
})

it("the total of a drill down of a visible or an empty group is the cell", async () => {
  const columns = columnsOf()
  for (const reader of ["full", "narrow"] as const) {
    const result = await run(
      sessions[reader],
      settingsOf({ rows: ["family", "month"] })
    )
    const rows = result.parts[0]!.rows.filter(
      ({ key }) => !key.some(({ type }) => type === "noAccess")
    )
    expect(rows.length).toBeGreaterThan(6)
    for (const row of rows) {
      const { key, cells } = row
      const drill = reportDrillSettings({
        applied: result.applied,
        timezone: env.catalog.timezone,
        ...{ columns, key: keyOf(result, row), part: 0 },
        ...{ group: { field: field("good") } },
        measures: report().measures,
      })
      if ("refused" in drill) throw new Error(drill.refused.message)
      const [total] = (await run(sessions[reader], drill.settings)).parts[0]!
        .rows
      expect(total!.cells, textOf(key).join("|")).toEqual(cells)
    }
  }
})
