import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  reportDrillSettings,
  reportFieldColumns,
  reportKeyParts,
  type Filter,
  type ReportNode,
  type ReportResult,
  type ReportSettings,
  type SessionClaims,
} from "simetra/model"
import {
  createAgentToolCatalog,
  fromPgPool,
  type CommandRuntime,
} from "simetra/server"
import { insertRow, newOrganization } from "./read-groups.support"
import {
  READER_ROLE_ID,
  REGION_READER_ROLE_ID,
  REPORT_ID,
  USER_ROLE_ID,
  dayOf,
  expectedTree,
  generator,
  heldFlowTarget,
  placeText,
  seedMovements,
  type Dates,
  type GroupNode,
  type MeasureName,
  type Movement,
  type Step,
} from "./report-time.support"
import { seedMember, sessionOf } from "./support/db"
import { heldLogin, runtime, type Env } from "./tenant-creation.support"

/**
 * Дерево полів звіту (спека звітів §5.4): сусіди в одному полі й своє частини.
 * DB, бо кожен ланцюг дерева — окремий оператор Postgres під RLS читача, а рядки
 * зводить сервер: чи згодні між собою їхні числа, місяці й місця документів,
 * видно лише на справжніх рядках. Еталон — самі рухи засіву (`expectedTree`).
 */

const target = heldFlowTarget()
let url = ""
const login = heldLogin(() => url, "report_tree")
let env: Env
let rt: CommandRuntime

/** Залишок є від грудня; у квітні рухів немає. */
const PERIOD: Dates = { from: "2025-01-10", to: "2025-06-20" }
const BALANCE = ["opening", "receipt", "closing"] as const
const TURNOVERS = ["receipt", "expense"] as const

let org = ""
let regions: [string, string]
let movements: Movement[]
let sessions: Record<"full" | "narrow", SessionClaims>
const READERS = ["full", "narrow"] as const
const seen = (reader: (typeof READERS)[number]) =>
  reader === "full"
    ? movements
    : movements.filter((m) => m.region === regions[0])

const report = () => env.catalog.reports!.find((r) => r.id === REPORT_ID)!
const measure = (name: string) =>
  report().measures.find((m) => m.name === name)!.id
const field = (name: string) =>
  name === "period" || name === "recorder"
    ? `${REPORT_ID}#${name}`
    : report().fields.find((f) => f.name === name)!.id

/** Поле за коротким іменем (`month`, `good`, …) і поля в ньому. */
type Branch = [name: string, ...rows: (string | Branch)[]]
type Tree = (string | Branch)[]
const STEPS = ["day", "month", "quarter", "year"]
const groupsOf = (tree: Tree): GroupNode[] =>
  tree.map((one) => {
    const [name, ...rows] = typeof one === "string" ? [one] : one
    return {
      ...(STEPS.includes(name)
        ? { field: "period" as const, step: name as Step }
        : { field: name as GroupNode["field"] }),
      ...(rows.length === 0 ? {} : { rows: groupsOf(rows) }),
    }
  })
const nodesOf = (groups: readonly GroupNode[]): ReportNode[] =>
  groups.map(({ field: name, step, rows }) => ({
    field: field(name),
    ...(step === undefined ? {} : { step }),
    ...(rows === undefined ? {} : { rows: nodesOf(rows) }),
  }))

type Part = ReportSettings["parts"][number]
const part = (rows: Tree, cols: Tree = [], own: Partial<Part> = {}): Part => ({
  rows: nodesOf(groupsOf(rows)),
  ...(cols.length === 0 ? {} : { cols: nodesOf(groupsOf(cols)) }),
  ...own,
})
const settingsOf = (
  parts: Part[],
  period: Dates = PERIOD,
  measures: readonly MeasureName[] = BALANCE
): ReportSettings => ({
  variant: report().variants[0]!.id,
  ...{ period, parts, measures: measures.map(measure) },
})
const run = (session: SessionClaims, settings: ReportSettings) =>
  rt.report(session, { report: REPORT_ID, settings })

type ResultPart = ReportResult["parts"][number]
const textOf = (key: ResultPart["rows"][number]["key"]) =>
  key.map((value) =>
    value.type === "empty"
      ? "∅"
      : value.type === "value"
        ? String(value.value)
        : "id" in value
          ? value.id
          : value.type
  )
const cellsOf = ({ cells }: ResultPart["rows"][number]) =>
  cells.map((cell) => ("value" in cell ? cell.value : `?${cell.missing}`))

/** Рядки й колонки частини в порядку показу, клітинки — за місцями. */
function shownOf(
  { columns, rows }: ResultPart,
  measures: readonly MeasureName[] = BALANCE
) {
  const heads = columns.flatMap(({ node, path }, at) =>
    at % measures.length === 0
      ? [{ text: placeText(node, textOf(path)), at }]
      : []
  )
  const lines = rows.map((row) => ({
    text: placeText(row.node, textOf(row.key)),
    cells: cellsOf(row),
  }))
  return {
    cols: heads.map(({ text }) => text),
    rows: lines.map(({ text }) => text),
    cells: Object.fromEntries(
      lines.map(({ text, cells }) => [
        text,
        Object.fromEntries(
          heads.map((head) => [
            head.text,
            Object.fromEntries(
              measures.map((name, i) => [name, cells[head.at + i]!])
            ),
          ])
        ),
      ])
    ),
  }
}

/** Те саме з рухів. */
function wanted(
  of: readonly Movement[],
  rows: Tree,
  cols: Tree = [],
  period: Dates = PERIOD,
  measures: readonly MeasureName[] = BALANCE
): ReturnType<typeof shownOf> {
  const expected = expectedTree(
    of,
    groupsOf(rows),
    groupsOf(cols),
    period,
    measures.some((name) => name === "opening" || name === "closing")
  )
  return {
    ...expected,
    cells: Object.fromEntries(
      Object.entries(expected.cells).map(([row, cells]) => [
        row,
        Object.fromEntries(
          Object.entries(cells).map(([col, cell]) => [
            col,
            Object.fromEntries(measures.map((name) => [name, cell[name]])),
          ])
        ),
      ])
    ),
  }
}

async function member(orgs: string[], roles: string[]) {
  const { user, members } = await seedMember(env.owner, orgs, roles)
  return { session: sessionOf(user), member: members[0]! }
}
const newRegion = (of: string) => insertRow(env.owner, "region", { org_id: of })
const newGood = () => insertRow(env.owner, "good", {})

/** Новий тенант, його читач і будівник рухів у ньому. */
async function tenant() {
  const own = await newOrganization(env.owner)
  const { session } = await member([own], [USER_ROLE_ID, READER_ROLE_ID])
  const movement = (change: Partial<Movement> & { at: string }): Movement => ({
    ...{ org: own, kind: "Intake", document: randomUUID(), type: "Receipt" },
    ...{ region: null, good: null, batch: null },
    ...{ cents: 100, units: 0, active: true },
    ...change,
  })
  return { org: own, session, movement }
}

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  rt = await runtime(env, fromPgPool(env.direct))

  org = await newOrganization(env.owner)
  regions = [await newRegion(org), await newRegion(org)]
  const goods = [await newGood(), await newGood(), await newGood()]
  const below = generator(1716)
  const pick = <T>(of: readonly T[]) => of[below(of.length)]!
  const days = ["2024-12-05", "2025-02-03", "2025-02-20", "2025-03-11"]
  const documents = Array.from({ length: 24 }, () => ({
    kind: pick(["Intake", "WriteOff"] as const),
    document: randomUUID(),
  }))
  movements = documents.flatMap((document) =>
    Array.from({ length: 2 + below(5) }, () => ({
      ...{ org, ...document, active: below(12) > 0 },
      at: `${pick([...days, "2025-05-02", "2025-06-01"])}T1${below(9)}:00:00.000Z`,
      type: below(5) < 3 ? ("Receipt" as const) : ("Expense" as const),
      region: pick(regions),
      good: pick([...goods, null]),
      batch: pick([1, 2, null]),
      cents: 1 + below(9_000),
      units: 1 + below(20),
    }))
  )
  await seedMovements(env.owner, movements)
  const full = await member([org], [USER_ROLE_ID, READER_ROLE_ID])
  const narrow = await member([org], [USER_ROLE_ID, REGION_READER_ROLE_ID])
  await env.owner.query(
    "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
    [org, narrow.member, regions[0]]
  )
  sessions = { full: full.session, narrow: narrow.session }
}, 120_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

describe("siblings inside one field", () => {
  it("the seed has the states the cases are about", () => {
    for (const reader of READERS) {
      const active = seen(reader).filter((m) => m.active)
      const inside = active.filter((m) => dayOf(m.at) >= PERIOD.from!)
      expect(inside.length).toBeGreaterThan(20)
      expect(inside.length).toBeLessThan(active.length)
      expect(active.some((m) => m.at.startsWith("2025-04"))).toBe(false)
      // Документ із кількома товарами: під ним залишку немає.
      const goods = new Map<string, Set<string | null>>()
      for (const m of inside)
        goods.set(m.document, (goods.get(m.document) ?? new Set()).add(m.good))
      expect(
        [...goods.values()].filter(({ size }) => size > 1).length
      ).toBeGreaterThan(3)
    }
    expect(seen("narrow").length).toBeLessThan(movements.length)
  })

  /** Окремо: разом широка таблиця переходить межу колонок. */
  const APART = [["opening"], ["closing"], ["receipt"], ["expense"]] as const
  it.each<[string, Tree, Tree?, (readonly (readonly MeasureName[])[])?]>([
    ["region → good, month", [["region", "good", "month"]]],
    ["month → good, batch", [["month", "good", "batch"]]],
    ["month → document, good", [["month", "recorder", "good"]]],
    [
      "good → document, (month → batch); region",
      [["good", "recorder", ["month", "batch"]], "region"],
    ],
    [
      "region → (good → month, batch), document",
      [["region", ["good", "month", "batch"], "recorder"]],
    ],
    ["document → good, region", [["recorder", "good", "region"]]],
    ["region → good, batch × month", [["region", "good", "batch"]], ["month"]],
    [
      "good × region → month, document",
      ["good"],
      [["region", "month", "recorder"]],
      APART,
    ],
    [
      "region → good, batch × quarter → month, document",
      [["region", "good", "batch"]],
      [["quarter", "month", "recorder"]],
      APART,
    ],
    // Найбільша глибина ланцюга: у таблиці разом з обох боків і в списку.
    [
      "region → good → batch × year → quarter → month",
      [["region", ["good", "batch"]]],
      [["year", ["quarter", "month"]]],
    ],
    [
      "quarter → month → region → good → batch → document",
      [["quarter", ["month", ["region", ["good", ["batch", "recorder"]]]]]],
    ],
  ])(
    "%s: the movements, for a full and a narrow reader",
    async (_, rows, cols = [], chunks = [BALANCE, TURNOVERS]) => {
      for (const measures of chunks)
        for (const reader of READERS) {
          const { parts } = await run(
            sessions[reader],
            settingsOf([part(rows, cols)], PERIOD, measures)
          )
          expect(shownOf(parts[0]!, measures), reader).toEqual(
            wanted(seen(reader), rows, cols, PERIOD, measures)
          )
        }
    }
  )

  // Мутація: під вузлом бачать лише ланцюг, що дав число.
  it.each<[string, Tree, Tree?]>([
    ["in rows", [["recorder", "good", "month"]]],
    ["in columns", ["recorder"], ["good", "month"]],
  ])(
    "a document over goods and months has no balance in either order: %s",
    async (_, first, columns = []) => {
      const turned = (tree: Tree): Tree =>
        tree.map((one): Tree[number] =>
          typeof one === "string"
            ? one
            : [one[0], ...(one.slice(1).reverse() as Tree)]
        )
      const [rows, cols] = [turned(first), [...columns].reverse()]
      // Місце обертається разом із сусідами.
      const documentsOf = (result: ReportResult) =>
        result.parts[0]!.rows.filter(({ node }) => node.length === 1).map(
          (row) => [textOf(row.key).join(), ...cellsOf(row).slice(0, 3)]
        )
      for (const reader of READERS) {
        const results = [
          await run(sessions[reader], settingsOf([part(first, columns)])),
          await run(sessions[reader], settingsOf([part(rows, cols)])),
        ]
        expect(shownOf(results[0]!.parts[0]!)).toEqual(
          wanted(seen(reader), first, columns)
        )
        expect(shownOf(results[1]!.parts[0]!)).toEqual(
          wanted(seen(reader), rows, cols)
        )
        const documents = documentsOf(results[0]!)
        expect(documents.length).toBeGreaterThan(5)
        for (const [, opening, receipt, closing] of documents) {
          expect([opening, closing]).toEqual([
            "?notApplicable",
            "?notApplicable",
          ])
          expect(receipt).toMatch(/^\d/)
        }
        expect(documentsOf(results[1]!)).toEqual(documents)
      }
      // Стан: сам місяць залишку не ховає.
      const alone = await run(
        sessions.full,
        settingsOf([part([["recorder", "month"]])])
      )
      for (const [, ...cells] of documentsOf(alone))
        expect(cells).not.toContain("?notApplicable")
    }
  )

  // Мутація: клітинку бере лише перший ланцюг.
  it("a pair that comes to zero in one chain only is there in either order, a pair of no chain is none", async () => {
    const { org: own, session, movement } = await tenant()
    const region = await newRegion(own)
    const [a, b] = [await newGood(), await newGood()]
    const [zero, other] = [randomUUID(), randomUUID()]
    const at = (day: string) => `2025-02-${day}T10:00:00.000Z`
    await seedMovements(env.owner, [
      // Нуль у регіоні, але не в товарах.
      movement({ at: at("01"), document: zero, batch: 1, region, good: a }),
      movement({
        ...{ at: at("01"), document: zero, batch: 1, region, good: b },
        cents: -100,
      }),
      movement({ at: at("02"), document: other, batch: 2, region, good: a }),
    ])
    for (const inside of [
      ["good", "region"],
      ["region", "good"],
    ]) {
      const { parts } = await run(
        session,
        settingsOf([part([["batch", ...inside]], ["recorder"])], PERIOD, [
          "receipt",
        ])
      )
      const { cells } = shownOf(parts[0]!, ["receipt"])
      const [first, second] = [zero, other].map((d) => placeText([0], [d]))
      expect(cells[placeText([0], ["1"])]).toEqual({
        [placeText([], [])]: { receipt: "0.00" },
        [first!]: { receipt: "0.00" },
        [second!]: { receipt: "?none" },
      })
      expect(cells[placeText([0], ["2"])]).toMatchObject({
        [first!]: { receipt: "?none" },
        [second!]: { receipt: "1.00" },
      })
    }
  })

  // Мутації: останній період — лише з рухів свого ланцюга; ланцюг читає своє
  // джерело, а не спільне.
  it.each<[string, Tree]>([
    ["documents", [["month", "recorder", "good"]]],
    ["goods first", [["month", "good", "recorder"]]],
    ["regions", [["month", "region", "good"]]],
  ])(
    "an open end: a shown month has every good with a balance, beside %s",
    async (_, rows) => {
      const { org: own, session, movement } = await tenant()
      const [region, second] = [await newRegion(own), await newRegion(own)]
      const [a, b] = [await newGood(), await newGood()]
      const at = (month: string) => `2025-${month}-10T10:00:00.000Z`
      const moved = [
        movement({ at: at("01"), region, good: a, cents: 1000 }),
        movement({ at: at("01"), region, good: b, cents: 300 }),
        // Березень: нуль у регіоні, але не в товарах.
        movement({ at: at("03"), region, good: a, cents: 200 }),
        movement({ at: at("03"), region, good: b, cents: -200 }),
        // Квітень: нуль у товарі, але не в регіонах.
        movement({ at: at("04"), region, good: a, cents: 700 }),
        movement({ at: at("04"), region: second, good: a, cents: -700 }),
        // Травень, останній: нуль за повним ключем, але не в документах — у
        // місячних підсумках руху немає.
        movement({ at: at("05"), region, good: a, cents: 500 }),
        movement({ at: at("05"), region, good: a, cents: -500 }),
      ]
      await seedMovements(env.owner, moved)
      const open: Dates = { from: "2025-01-01", to: null }
      const { parts } = await run(session, settingsOf([part(rows)], open))
      const [{ rows: found }] = parts as [ResultPart]
      const months = found
        .filter(({ key }) => key.length === 1)
        .map(({ key }) => textOf(key)[0]!)
      expect(months.length).toBeGreaterThan(2)
      const good = [0, rows[0]!.indexOf("good") - 1]
      const balances = found
        .filter(({ node }) => node.join() === good.join())
        .map((row) => [...textOf(row.key), cellsOf(row)[2]!])
      const until = (month: string, id: string) =>
        moved
          .filter((m) => m.good === id && dayOf(m.at).slice(0, 7) <= month)
          .reduce((sum, { cents }) => sum + cents, 0)
      expect(new Map(balances.map(([m, g, n]) => [`${m} ${g}`, n]))).toEqual(
        new Map(
          months.flatMap((month) =>
            [a, b].map((id) => [
              `${month} ${id}`,
              `${until(month.slice(0, 7), id) / 100}.00`,
            ])
          )
        )
      )
    }
  )

  // Мутація: місце документа — номер у своєму операторі.
  it("documents of a shared row stand by their time, whichever chain has them", async () => {
    const { org: own, session, movement } = await tenant()
    const region = await newRegion(own)
    const [a, b] = [await newGood(), await newGood()]
    const before = "2024-12-10T10:00:00.000Z"
    const at = (day: number) => `2025-02-0${day}T10:00:00.000Z`
    const documents = Array.from({ length: 5 }, () => randomUUID())
    // Другий і четвертий: нуль у регіоні, але не в товарах.
    const isZero = (i: number) => i % 2 === 1
    await seedMovements(env.owner, [
      // Залишок до періоду — лише в товарах: у регіоні рядка початку немає.
      movement({ at: before, region, good: a, cents: 500 }),
      movement({ at: before, region, good: b, cents: -500 }),
      ...documents.flatMap((document, i) => [
        movement({ at: at(i + 1), document, region, good: a, cents: 300 }),
        ...(isZero(i)
          ? [
              movement({
                at: at(i + 1),
                document,
                region,
                good: b,
                cents: -300,
              }),
            ]
          : []),
      ]),
    ])
    for (const inside of [
      ["region", "good"],
      ["good", "region"],
    ])
      for (const direction of ["asc", "desc"] as const) {
        const order = [{ by: field("recorder"), direction }]
        const wantedOrder =
          direction === "asc" ? documents : [...documents].reverse()
        const tree = settingsOf([
          part([["recorder", ...inside]]),
          part(["batch"], [["recorder", ...inside]], {
            measures: [measure("receipt"), measure("closing")],
          }),
        ])
        const { parts } = await run(session, { ...tree, order })
        const shared = (
          lines: { node: number[]; key: ResultPart["rows"][number]["key"] }[]
        ) =>
          lines
            .filter(({ node }) => node.length === 1)
            .map(({ key }) => textOf(key)[0])
        expect(shared(parts[0]!.rows), `${inside} ${direction}`).toEqual(
          wantedOrder
        )
        // Колонка документа — по одній на показник.
        const heads = parts[1]!.columns.map(({ node, path }) => ({
          ...{ node, key: path },
        }))
        expect([...new Set(shared(heads))], `${inside} ${direction}`).toEqual(
          wantedOrder
        )
      }
  })
})

describe("what a part has of its own", () => {
  const over = (name: string, value: unknown, op = "eq") =>
    ({ where: { attribute: field(name), op, value } }) as { where: Filter }

  // Мутації: відбір частини — лише в оборотах чи лише в залишку; відбір першої
  // частини діє в другій; порядок частини відкинуто.
  it("its filters act in it alone, beside the shared ones, in the turnovers and in the balance", async () => {
    const tree: Tree = [["good", "month", "region"]]
    const shared = over("batch", [1, 2], "in")
    const inShared = (m: Movement) => m.batch !== null
    for (const reader of READERS) {
      // Вузький читач бачить один регіон, тож відбір — за партією.
      const own =
        reader === "full" ? over("region", regions[0]) : over("batch", 1)
      const inOwn = (m: Movement) =>
        reader === "full" ? m.region === regions[0] : m.batch === 1
      const { parts } = await run(sessions[reader], {
        ...settingsOf([
          part(tree, [], { filters: [own] }),
          part(tree),
          part(["good"], ["month"], { filters: [own] }),
        ]),
        filters: [shared],
      })
      const all = seen(reader).filter(inShared)
      const narrowed = all.filter(inOwn)
      // Стан: відбір міняє і обороти, і залишок до періоду.
      for (const isBefore of [true, false]) {
        const count = (of: readonly Movement[]) =>
          of.filter((m) => m.active && dayOf(m.at) < PERIOD.from! === isBefore)
            .length
        expect(count(narrowed)).toBeGreaterThan(0)
        expect(count(narrowed)).toBeLessThan(count(all))
      }
      expect(shownOf(parts[0]!), reader).toEqual(wanted(narrowed, tree))
      expect(shownOf(parts[1]!), reader).toEqual(wanted(all, tree))
      expect(shownOf(parts[2]!), reader).toEqual(
        wanted(narrowed, ["good"], ["month"])
      )
    }
  })

  it("a filter by a document holds the balance of its part alone", async () => {
    const { session, movement } = await tenant()
    const good = await newGood()
    const at = (day: string) => `2025-02-${day}T10:00:00.000Z`
    const held = movement({ at: at("02"), good, cents: 500 })
    await seedMovements(env.owner, [
      movement({ at: at("01"), good, cents: 1000 }),
      held,
      movement({ at: at("03"), good, cents: 7000 }),
    ])
    const { parts } = await run(
      session,
      settingsOf([
        part(["good"], [], {
          filters: [
            over("recorder", { type: "Document.Intake", id: held.document }),
          ],
        }),
        part(["good"]),
      ])
    )
    expect(parts.map(({ rows }) => rows.map(cellsOf))).toEqual([
      Array(2).fill(["10.00", "5.00", "15.00"]),
      Array(2).fill(["0.00", "85.00", "85.00"]),
    ])
  })

  it("its order stands instead of the shared one, on every level of its tree", async () => {
    const tree: Tree = [["good", "region", "batch"]]
    const by = (direction: "asc" | "desc") => [
      { by: measure("closing"), direction },
    ]
    const { parts } = await run(sessions.full, {
      ...settingsOf([part(tree, [], { order: by("asc") }), part(tree)]),
      order: by("desc"),
    })
    const cells = wanted(movements, tree)
    /** Залишок братів — рядків одного вузла під одним батьком. */
    const familiesOf = ({ rows }: ResultPart) => {
      const out = new Map<string, number[]>()
      for (const { node, key } of rows) {
        if (key.length === 0) continue
        const text = textOf(key)
        const family = placeText(node, text.slice(0, -1))
        const cell = cells.cells[placeText(node, text)]![placeText([], [])]!
        out.set(family, [...(out.get(family) ?? []), Number(cell.closing)])
      }
      return [...out.values()]
    }
    for (const [i, sign] of [1, -1].entries()) {
      const families = familiesOf(parts[i]!)
      expect(
        families.filter(({ length }) => length > 1).length
      ).toBeGreaterThan(5)
      for (const family of families)
        expect(family).toEqual([...family].sort((a, b) => sign * (a - b)))
    }
  })
})

// Мутація: розшифровка бере лише спільні відбори.
it("the total of a drill down is the cell of every node of every part", async () => {
  const filters = [
    {
      where: {
        attribute: field("batch"),
        op: "in" as const,
        value: [1, 2],
      },
    },
  ]
  const parts = [
    part([["region", "good", "month"]], [], {
      filters: [
        {
          where: {
            attribute: field("good"),
            op: "in",
            value: [...new Set(movements.map((m) => m.good))]
              .filter((good) => good !== null)
              .slice(0, 2),
          },
        },
      ],
    }),
    part([["good", "recorder", "batch"]], ["region", "month"], {
      measures: [measure("receipt"), measure("expense")],
    }),
    part([["region", "good"]], [["quarter", "month", "batch"]], { filters }),
  ]
  const columns = reportFieldColumns(
    report(),
    env.catalog.registers!.find((r) => r.id === report().sources[0]!.register)!,
    env.catalog.objects
  )
  for (const reader of READERS) {
    const session = sessions[reader]
    const result = await run(session, settingsOf(parts))
    const { applied } = result
    const places = result.parts.flatMap(({ columns: heads, rows }, p) => {
      const { rows: tree, cols } = applied.settings.parts[p]!
      const size = p === 1 ? 2 : BALANCE.length
      return rows.flatMap((row) =>
        heads.flatMap(({ node, path }, i) =>
          i % size === 0
            ? [
                {
                  ...{
                    p,
                    at: `${p}: ${row.node.join(".")} × ${node.join(".")}`,
                  },
                  key: [
                    ...reportKeyParts(tree, row.node, row.key),
                    ...reportKeyParts(cols, node, path),
                  ],
                  cells: cellsOf(row).slice(i, i + size),
                },
              ]
            : []
        )
      )
    })
    const wrong: unknown[] = []
    const compared = new Set<string>()
    const nodes = new Set(places.map(({ at }) => at))
    const work = async () => {
      for (let place = places.pop(); place; place = places.pop()) {
        const { p, at, key, cells } = place
        if (cells.every((cell) => /^\?no/.test(cell))) continue
        const drill = reportDrillSettings({
          ...{ applied, columns, key, part: p },
          timezone: env.catalog.timezone,
          measures: report().measures,
          group: { field: field("period"), step: "year" },
        })
        if ("refused" in drill) throw new Error(drill.refused.message)
        const [total] = (await run(session, drill.settings)).parts[0]!.rows
        const numbers = cellsOf(total!)
        compared.add(at)
        if (
          numbers.length !== cells.length ||
          !cells.every((cell, i) => /^\?no/.test(cell) || cell === numbers[i])
        )
          wrong.push({
            at,
            key: textOf(key.map(({ value }) => value)),
            cells,
            numbers,
          })
      }
    }
    await Promise.all(Array.from({ length: 8 }, work))
    expect(wrong).toEqual([])
    expect(compared).toEqual(nodes)
  }
})

// І8, П4: інструмент агента й закріплення не дають нічого понад людину.
it("an agent and a pin give the tree of the person, and only of the pinned scope", async () => {
  const [a, b] = [
    await newOrganization(env.owner),
    await newOrganization(env.owner),
  ]
  const { session } = await member([a, b], [USER_ROLE_ID, READER_ROLE_ID])
  const regionOf = { [a]: await newRegion(a), [b]: await newRegion(b) }
  const good = await newGood()
  const moved = [a, b].flatMap((own, o) =>
    ["2024-12-10", "2025-02-10", "2025-03-10"].map((day, i) => ({
      ...{ org: own, kind: "Intake" as const, document: randomUUID() },
      ...{ at: `${day}T10:00:00.000Z`, type: "Receipt" as const, active: true },
      ...{ region: regionOf[own]!, good, batch: i, units: 1 },
      cents: 10 ** (o * 3 + i) * 100,
    }))
  )
  await seedMovements(env.owner, moved)
  const tree: Tree = [["good", "region", "month"]]
  const inPart = (m: Movement) => m.batch !== 1
  const settings = settingsOf([
    part(tree, [], {
      filters: [
        { where: { attribute: field("batch"), op: "in", value: [0, 2] } },
      ],
    }),
    part(tree),
  ])
  const stranger = await tenant()
  const act = { act: { sub: stranger.session.sub } }
  const ref = { kind: "Report", name: "FlowReport" } as const
  const tools = createAgentToolCatalog({ runtime: rt })
  for (const [pin, of] of [
    [{}, moved],
    [{ pin: a }, moved.filter((m) => m.org === a)],
  ] as const) {
    const human = await run({ ...session, ...pin }, settings)
    expect(human.parts.map((one) => shownOf(one))).toEqual([
      wanted(of.filter(inPart), tree),
      wanted(of, tree),
    ])
    expect(
      await tools.call({ ...session, ...pin, ...act }, "report", {
        report: ref,
        settings,
      })
    ).toMatchObject({ state: "done", data: { parts: human.parts } })
  }
})
