import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  standardElementId,
  type ReportNode,
  type ReportResult,
  type ReportSettings,
  type RuntimeCatalog,
} from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import { uuid } from "../../compiler/__tests__/helpers"
import type { ReadStatement } from "../read"
import { prepareReport, reportCrossing } from "../report"
import { reportResult } from "../report-result"

/**
 * Зведення ланцюгів дерева в одну частину (спека звітів §5.4, §5.5): сусіди в
 * полі, спільні рядки, межа й причини без числа. Unit, бо рядки кожного
 * оператора тут підставлено, а зводить їх сервер; числа доводить DB-тест.
 */

let catalog: RuntimeCatalog
beforeAll(async () => {
  catalog = structuredClone(
    buildRuntimeCatalog((await compile(kitchenSink())).model!)
  )
  // Без `onlyBy`: причина без числа тут — лише від дерева.
  for (const measure of catalog.reports![0]!.measures)
    if ("onlyBy" in measure) delete measure.onlyBy
})

const report = () => catalog.reports![0]!
const measure = (name: string) =>
  report().measures.find((m) => m.name === name)!.id

/** Групи тесту: як їх зве налаштування і як — ключ рядка бази. */
type Name = "company" | "item" | "month" | "recorder"
const COLUMNS: Record<Name, (value: string | null) => object> = {
  company: (org_id) => ({ org_id }),
  item: (item_id) => ({ item_id }),
  month: (value) => ({ [JSON.stringify(["period", "month"])]: value }),
  recorder: (recorder_id) => ({
    recorder_type: recorder_id === null ? null : "sale",
    recorder_id,
  }),
}
const field = (name: Name): ReportNode => {
  const standard = (logicalName: string) =>
    standardElementId(report().id, { logicalName })
  if (name === "month") return { field: standard("period"), step: "month" }
  if (name === "recorder") return { field: standard("recorder") }
  return { field: report().fields.find((f) => f.name === name)!.id }
}
/** Поле з полями в ньому. */
const node = (name: Name, ...rows: ReportNode[]): ReportNode => ({
  ...field(name),
  ...(rows.length === 0 ? {} : { rows }),
})

type Row = [key: Partial<Record<Name, string>>, value: string, place?: number]
/** Відповідь оператора над цими групами: рівень рядка — групи його ключа. */
const answer = (groups: readonly Name[], rows: readonly Row[]) =>
  rows.map(([key, value, place]) => ({
    key: JSON.stringify(
      Object.assign({}, ...groups.map((g) => COLUMNS[g](key[g] ?? null)))
    ),
    n: "1",
    level: String(groups.reduce((n, g) => n * 2 + (g in key ? 0 : 1), 0)),
    ...(place === undefined ? {} : { place: String(place) }),
    sum: JSON.stringify({ [measure("closing")]: value }),
  }))

type Answers = [groups: Name[], rows: Row[]][]

/** `answers` — за порядком операторів; їхні групи звіряє сам рівень рядка. */
async function formed(
  parts: ReportSettings["parts"],
  answers: Answers,
  change: Partial<ReportSettings> = {},
  of = catalog
) {
  const resolved = prepareReport(of, "user", {
    report: report().id,
    settings: {
      variant: report().variants[0]!.id,
      period: { from: null, to: null },
      ...{ parts, measures: [measure("closing")] },
      ...change,
    },
  })
  if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
  const sent: ReadStatement[] = []
  const result = await reportResult(
    of,
    resolved,
    { now: "" },
    { from: null, to: null },
    new Map(
      resolved.parts.flatMap(({ document }) =>
        document === undefined
          ? []
          : [[`${document.label} ${document.id}`, "2026-01-01T00:00:00Z"]]
      )
    ),
    (statement) => {
      if (!statement.text.includes("count(*)")) return Promise.resolve([])
      sent.push(statement)
      const [groups, rows] = answers[sent.length - 1]!
      return Promise.resolve(answer(groups, rows))
    }
  )
  expect(sent).toHaveLength(answers.length)
  return { result, sent }
}

const keyText = (key: ReportResult["parts"][number]["rows"][number]["key"]) =>
  key
    .map((value) =>
      value.type === "value"
        ? String(value.value)
        : "id" in value
          ? value.id.slice(-1)
          : value.type
    )
    .join("/")

/** Аркуш рядками: місце, ключ і клітинки. */
const sheet = (
  result: Awaited<ReturnType<typeof formed>>["result"],
  at = 0
) => {
  if ("error" in result) throw new Error(JSON.stringify(result.error))
  const part = result.parts[at]!
  return {
    columns: part.columns.map(({ node, path }) => [
      node.join("."),
      keyText(path),
    ]),
    rows: part.rows.map(({ node, key, cells }) => [
      node.join("."),
      keyText(key),
      ...cells.map((cell) => ("value" in cell ? cell.value : cell.missing)),
    ]),
  }
}

const [A, B, C] = [1, 2, 3].map(uuid) as [string, string, string]
const [JAN, FEB] = ["2026-01-01", "2026-02-01"]

describe("siblings inside one field", () => {
  // Рух, що звівся до нуля за товаром, місяць показує: рядок `B` дає лише він.
  const byItem: Row[] = [
    [{}, "10"],
    [{ company: A }, "10"],
    [{ company: A, item: C }, "10"],
  ]
  const byMonth: Row[] = [
    [{}, "10"],
    [{ company: B }, "0"],
    [{ company: B, month: FEB }, "0"],
    [{ company: B, month: JAN }, "5"],
    [{ company: A }, "10"],
    [{ company: A, month: JAN }, "10"],
  ]

  // Мутації: рядки батька — лише з першого ланцюга; сусіди зливаються за ключем.
  it("a row of the field stands once, from any of the chains, with all of the first sibling before the second", async () => {
    const { result } = await formed(
      [{ rows: [node("company", node("item"), node("month"))] }],
      [
        [["company", "item"], byItem],
        [["company", "month"], byMonth],
      ]
    )
    expect(sheet(result)).toEqual({
      columns: [["", ""]],
      rows: [
        ["", "", "10"],
        ["0", "1", "10"],
        ["0.0", "1/3", "10"],
        ["0.1", `1/${JAN}`, "10"],
        ["0", "2", "0"],
        ["0.1", `2/${JAN}`, "5"],
        ["0.1", `2/${FEB}`, "0"],
      ],
    })
  })

  it("the other order of siblings gives the same rows and cells of the field", async () => {
    const parentsOf = async (first: Name, second: Name) => {
      const of = { item: byItem, month: byMonth } as Record<Name, Row[]>
      const { result } = await formed(
        [{ rows: [node("company", node(first), node(second))] }],
        [
          [["company", first], of[first]],
          [["company", second], of[second]],
        ]
      )
      return sheet(result).rows.filter(([at]) => !String(at).includes("."))
    }
    const expected = [
      ["", "", "10"],
      ["0", "1", "10"],
      ["0", "2", "0"],
    ]
    expect(await parentsOf("item", "month")).toEqual(expected)
    expect(await parentsOf("month", "item")).toEqual(expected)
  })

  // Мутація: місце дітей шукають лише за ключем батька.
  it("two equal siblings are two places with rows of their own", async () => {
    const rows: Row[] = [
      [{}, "3"],
      [{ item: A }, "3"],
    ]
    const { result } = await formed(
      [{ rows: [node("item"), node("item")] }],
      [
        [["item"], rows],
        [["item"], rows],
      ]
    )
    expect(sheet(result).rows).toEqual([
      ["", "", "3"],
      ["0", "1", "3"],
      ["1", "1", "3"],
    ])
  })
})

// Умова С4. Мутація: клітинку бере лише перетин першого сусіда.
it("a cell of a shared row and column is taken from any chain that has it; none — when no one has", async () => {
  const parts = [
    {
      rows: [node("company", node("item"), node("month"))],
      cols: [node("recorder")],
    },
  ]
  const turnovers = structuredClone(catalog)
  for (const one of turnovers.reports![0]!.measures)
    if ("value" in one) one.value = "receipt"
  const { result } = await formed(
    parts,
    [
      [
        ["company", "item", "recorder"],
        [
          [{}, "9"],
          [{ recorder: A }, "4", 1],
          [{ company: A }, "4"],
          [{ company: A, recorder: A }, "4", 1],
        ],
      ],
      [
        ["company", "month", "recorder"],
        [
          [{}, "9"],
          [{ recorder: B }, "5", 2],
          [{ recorder: A }, "4", 1],
          [{ company: A }, "4"],
          [{ company: B }, "5"],
          [{ company: B, recorder: B }, "5", 2],
        ],
      ],
    ],
    {},
    turnovers
  )
  expect(sheet(result)).toEqual({
    columns: [
      ["", ""],
      ["0", "1"],
      ["0", "2"],
    ],
    rows: [
      ["", "", "9", "4", "5"],
      ["0", "1", "4", "4", "none"],
      ["0", "2", "5", "none", "5"],
    ],
  })
})

// Умова С3. Мутація: під вузлом бачать лише ланцюг, що дав число, — тоді
// відповідь міняється з порядком сусідів.
describe("a balance of a document with siblings inside", () => {
  const byItem: Row[] = [
    [{}, "8"],
    [{ recorder: A }, "8", 1],
    [{ recorder: A, item: B }, "8", 1],
  ]
  const byMonth: Row[] = [
    [{}, "8"],
    [{ recorder: A }, "8", 1],
    [{ recorder: A, month: JAN }, "8", 1],
  ]
  const [item, month]: Answers = [
    [["recorder", "item"], byItem],
    [["recorder", "month"], byMonth],
  ]

  it("has none while one of them is no time, whatever their order", async () => {
    const rows = (...names: Name[]) => [
      { rows: [node("recorder", ...names.map((name) => node(name)))] },
    ]
    const total = ["", "", "8"]
    const document = ["0", "1", "notApplicable"]
    expect(
      sheet((await formed(rows("item", "month"), [item!, month!])).result).rows
    ).toEqual([total, document, ["0.0", "1/2", "8"], ["0.1", `1/${JAN}`, "8"]])
    expect(
      sheet((await formed(rows("month", "item"), [month!, item!])).result).rows
    ).toEqual([total, document, ["0.0", `1/${JAN}`, "8"], ["0.1", "1/2", "8"]])
    // Сам місяць документа числа не ховає.
    expect(
      sheet((await formed(rows("month"), [month!])).result).rows[1]
    ).toEqual(["0", "1", "8"])
  })

  it("the columns count too, in any of their branches", async () => {
    const { result } = await formed(
      [{ rows: [node("recorder")], cols: [node("month"), node("item")] }],
      [
        [
          ["recorder", "month"],
          [...byMonth, [{ month: JAN }, "8"]],
        ],
        [
          ["recorder", "item"],
          [...byItem, [{ item: B }, "8"]],
        ],
      ]
    )
    expect(sheet(result).rows).toEqual([
      ["", "", "8", "8", "8"],
      ["0", "1", "notApplicable", "8", "8"],
    ])
  })
})

describe("the bound of rows", () => {
  const list = (count: number): Row[] =>
    Array.from({ length: count }, (_, i) => [{ company: uuid(i + 10) }, "1"])
  const shared: Row[] = [[{}, "1"], ...list(4_999)]
  const under = (name: Name, count: number): Row[] =>
    list(count).map(([{ company }, value]) => [
      { company: company!, [name]: name === "month" ? JAN : A },
      value,
    ])
  const parts = () => [{ rows: [node("company", node("item"), node("month"))] }]
  const both = (more: number): Answers => [
    [
      ["company", "item"],
      [...shared, ...under("item", 3_000)],
    ],
    [
      ["company", "month"],
      [...shared, ...under("month", 2_000 + more)],
    ],
  ]
  const boundsOf = (sent: readonly ReadStatement[]) =>
    sent.map(({ params }) =>
      Math.max(
        ...params.flatMap((one) => (/^\d{4,5}$/.test(one ?? "") ? [+one!] : []))
      )
    )

  // Мутації: спільні рядки лічаться в кожному ланцюгу; другий оператор дістає
  // лише залишок межі й відмовляє звітові, що в неї вміщається.
  it("counts a shared row once, and the next statement may repeat it", async () => {
    const full = await formed(parts(), both(0))
    expect(sheet(full.result).rows).toHaveLength(10_000)
    expect(boundsOf(full.sent)).toEqual([10_001, 7_001])
    const { result } = await formed(parts(), both(1))
    expect(result).toEqual({
      error: {
        code: "command.invalid",
        reason: "too-many-groups",
        path: "settings.parts.0.rows",
        pathKind: "structural",
        object: { kind: "Report", name: "StockFlow" },
      },
    })
  })

  // Мутація: межу судить лише оператор — нових рядків менше за повторні.
  it("a chain that repeats none of the shared rows is still bounded", async () => {
    const others: Row[] = Array.from({ length: 2_001 }, (_, i) => [
      { company: uuid(i + 6_000) },
      "1",
    ])
    const { result } = await formed(parts(), [
      [
        ["company", "item"],
        [...shared, ...under("item", 3_000)],
      ],
      [
        ["company", "month"],
        [[{}, "1"], ...others],
      ],
    ])
    expect(result).toMatchObject({ error: { path: "settings.parts.0.rows" } })
  })
})

describe("what a part has of its own", () => {
  const rows: Row[] = [
    [{}, "3"],
    [{ item: A }, "1"],
    [{ item: B }, "2"],
  ]
  const by = (direction: "asc" | "desc") => [
    { by: measure("closing"), direction },
  ]

  // Мутації: умова й порядок першої частини йдуть у другу.
  it("filters and an order act in the part alone", async () => {
    const one: [Name[], Row[]] = [["item"], rows]
    const where = {
      ...{ attribute: field("company").field, op: "eq" as const },
      value: C,
    }
    const over = {
      ...{ attribute: measure("closing"), op: "gt" as const },
      value: "1",
    }
    const { result, sent } = await formed(
      [
        { rows: [node("item")] },
        { rows: [node("item")], order: by("asc"), filters: [{ where }] },
        { rows: [node("item")], filters: [{ where: over }] },
      ],
      [one, one, one],
      { order: by("desc") }
    )
    const keysOf = (part: number) =>
      sheet(result, part).rows.map(([, key]) => key)
    expect([0, 1, 2].map(keysOf)).toEqual([
      ["", "2", "1"],
      ["", "1", "2"],
      ["", "2"],
    ])
    const isNarrowed = ({ text, params }: ReadStatement) =>
      text.includes(`t."org_id" = $`) && params.includes(C)
    expect(sent.map(isNarrowed)).toEqual([false, true, false])
  })
})

describe("what a field has of its own", () => {
  const by = (attribute: string, direction: "asc" | "desc" = "desc") => [
    { by: attribute, direction },
  ]
  const closing = () => measure("closing")
  const over = (value: string) => ({
    where: { attribute: closing(), op: "gt" as const, value },
  })
  const { company, item } = {
    company: (own: Partial<ReportNode>, ...rows: ReportNode[]) => ({
      ...node("company", ...rows),
      ...own,
    }),
    item: (own: Partial<ReportNode> = {}) => ({ ...node("item"), ...own }),
  }
  const pair = (one: string, inside: string, value: string): Row => [
    { company: one, item: inside },
    value,
  ]
  /** `A` — 10 з 6, 3 і 1; `B` — 4 з 9 і −5. */
  const rows: Row[] = [
    [{}, "14"],
    [{ company: A }, "10"],
    [{ company: B }, "4"],
    ...[pair(A, A, "1"), pair(A, B, "6"), pair(A, C, "3")],
    ...[pair(B, A, "-5"), pair(B, C, "9")],
  ]
  const shown = async (
    part: ReportSettings["parts"][number],
    change: Partial<ReportSettings> = {}
  ) => {
    const { result } = await formed(
      [part],
      [[["company", "item"], rows]],
      change
    )
    return sheet(result)
  }
  const keysOf = async (...args: Parameters<typeof shown>) =>
    (await shown(...args)).rows.map(([, key]) => key)

  // Мутації: порядок поля йде вглиб; порядок частини лишається й у полі.
  it("an order is of the rows of the field alone, instead of the order above", async () => {
    const order = by(closing())
    expect(await keysOf({ rows: [company({}, item())] }, { order })).toEqual([
      ...["", "1", "1/2", "1/3", "1/1"],
      ...["2", "2/3", "2/1"],
    ])
    expect(
      await keysOf(
        { rows: [company({ order: by(closing(), "asc") }, item())] },
        { order }
      )
    ).toEqual(["", "2", "2/3", "2/1", "1", "1/2", "1/3", "1/1"])
    expect(
      await keysOf(
        { rows: [company({}, item({ order: by(closing(), "asc") }))] },
        { order }
      )
    ).toEqual(["", "1", "1/1", "1/3", "1/2", "2", "2/1", "2/3"])
  })

  // Мутація: колонку впорядковує порядок частини.
  it("so is the order of a field of columns", async () => {
    const headsOf = async (own: Partial<ReportNode>) => {
      const period = field("month").field
      const { result } = await formed(
        [
          {
            rows: [],
            cols: [node("company", { ...node("month"), ...own })],
            order: by(period, "asc"),
          },
        ],
        [
          [
            ["company", "month"],
            [
              [{}, "3"],
              [{ company: A }, "3"],
              [{ company: A, month: JAN }, "1"],
              [{ company: A, month: FEB }, "2"],
            ],
          ],
        ]
      )
      return sheet(result).columns.map(([, key]) => key)
    }
    expect(await headsOf({})).toEqual(["", "1", `1/${JAN}`, `1/${FEB}`])
    expect(await headsOf({ order: by(field("month").field) })).toEqual([
      ...["", "1", `1/${FEB}`, `1/${JAN}`],
    ])
  })

  // Мутації: рядок лишається над показаним, як за відбору частини; відбір поля
  // судить і рядки під ним; батько без рядків відпадає.
  it("a filter by a measure drops rows of the field with all under them, and no number changes", async () => {
    expect(
      (await shown({ rows: [company({ filters: [over("5")] }, item())] })).rows
    ).toEqual([
      ["", "", "14"],
      ["0", "1", "10"],
      ["0.0", "1/1", "1"],
      ["0.0", "1/2", "6"],
      ["0.0", "1/3", "3"],
    ])
    expect(
      (await shown({ rows: [company({}, item({ filters: [over("6")] }))] }))
        .rows
    ).toEqual([
      ["", "", "14"],
      ["0", "1", "10"],
      ["0", "2", "4"],
      ["0.0", "2/3", "9"],
    ])
    expect(
      await keysOf({ rows: [company({ filters: [over("99")] }, item())] })
    ).toEqual([""])
  })

  // Мутація: відбір частини судить раніше, і батька тримає вже відкинутий рядок.
  it("a filter of the part judges what the filters of the fields left", async () => {
    const part = (own: Partial<ReportNode>) => ({
      rows: [company({}, item(own))],
      filters: [over("5")],
    })
    expect(await keysOf(part({}))).toEqual(["", "1", "1/2", "2", "2/3"])
    const under = { attribute: closing(), op: "lt" as const, value: "9" }
    expect(await keysOf(part({ filters: [{ where: under }] }))).toEqual([
      ...["", "1", "1/2"],
    ])
  })

  it("its measure is counted and has no column", () => {
    const resolved = prepareReport(catalog, "user", {
      report: report().id,
      settings: {
        variant: report().variants[0]!.id,
        period: { from: null, to: null },
        measures: [measure("opening")],
        parts: [
          { rows: [item({ filters: [over("1")] })] },
          { rows: [item({ order: by(closing()) })] },
          { rows: [item()] },
        ],
      },
    })
    if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
    expect(resolved.parts.map(({ acting }) => acting)).toEqual([
      ...[[closing()], [closing()], []],
    ])
    expect(
      resolved.parts.map(({ measures }) => measures.map(({ name }) => name))
    ).toEqual([["opening", "closing"], ["opening", "closing"], ["opening"]])
    expect(resolved.parts[0]!.shown).toEqual([measure("opening")])
  })
})

it("columns are a tree too: a child stands under its parent, siblings one after another", async () => {
  const { result } = await formed(
    [{ rows: [], cols: [node("company", node("item"), node("month"))] }],
    [
      [
        ["company", "item"],
        [
          [{}, "3"],
          [{ company: B }, "2"],
          [{ company: A }, "1"],
          [{ company: A, item: C }, "1"],
        ],
      ],
      [
        ["company", "month"],
        [
          [{}, "3"],
          [{ company: A }, "1"],
          [{ company: A, month: JAN }, "1"],
        ],
      ],
    ]
  )
  expect(sheet(result)).toEqual({
    columns: [
      ["", ""],
      ["0", "1"],
      ["0.0", "1/3"],
      ["0.1", `1/${JAN}`],
      ["0", "2"],
    ],
    rows: [["", "", "3", "1", "1", "1", "2"]],
  })
})

// Умови Щ1, Щ5–Щ7: рядок стоїть на вузлі, а вузол має кілька полів.
describe("several fields in one row", () => {
  /** Вузол, чий рядок має всі ці поля. */
  const pair = (names: Name[], own: Partial<ReportNode> = {}): ReportNode => ({
    ...field(names[0]!),
    with: names.slice(1).map((name) => ({ field: field(name).field })),
    ...own,
  })
  const [R1, R2] = [7, 8].map(uuid) as [string, string]
  const closing = () => measure("closing")
  const over = (value: string) => ({
    where: { attribute: closing(), op: "gt" as const, value },
  })
  const setsOf = (sent: readonly ReadStatement[]) =>
    sent.map(({ text }) => /GROUPING SETS \((.*?)\) WINDOW/.exec(text)![1])

  // Під компанією: вузол із товаром (ключ 2) і вузол «Документ, Товар» (ключ 3).
  const byItem: Row[] = [
    [{}, "9"],
    [{ company: A }, "4"],
    [{ company: B }, "5"],
    [{ company: A, item: C }, "4"],
    [{ company: B, item: C }, "1"],
    [{ company: B, item: A }, "4"],
  ]
  const byPair: Row[] = [
    [{}, "9"],
    [{ company: A }, "4"],
    [{ company: B }, "5"],
    [{ company: A, recorder: R2, item: C }, "1", 2],
    [{ company: A, recorder: R1, item: C }, "3", 1],
    [{ company: B, recorder: R1, item: C }, "1", 1],
    [{ company: B, recorder: R1, item: A }, "4", 1],
  ]
  /** Обидва порядки сусідів: рядки вузла з місцем, яке він має в цьому порядку. */
  const siblings = async (
    own: { single?: Partial<ReportNode>; pair?: Partial<ReportNode> } = {},
    part: Partial<ReportSettings["parts"][number]> = {}
  ) => {
    const single = { ...field("item"), ...own.single }
    const double = pair(["recorder", "item"], own.pair)
    const answers: Answers = [
      [["company", "item"], byItem],
      [["company", "recorder", "item"], byPair],
    ]
    const rowsOf = async (inside: ReportNode[], of: Answers) =>
      sheet(
        (await formed([{ rows: [node("company", ...inside)], ...part }], of))
          .result
      ).rows
    return {
      first: await rowsOf([single, double], answers),
      last: await rowsOf([double, single], [...answers].reverse()),
    }
  }

  // Мутації: батька шукають за ключем без одного значення; вузол рядка беруть за
  // довжиною ключа.
  it("siblings of one field and of two stand under one parent, in either order", async () => {
    const { first, last } = await siblings()
    const [total, a, b] = [
      ["", "", "9"],
      ["0", "1", "4"],
      ["0", "2", "5"],
    ]
    expect(first).toEqual([
      ...[total, a],
      ...[["0.0", "1/3", "4"]],
      ...[
        ["0.1", "1/7/3", "3"],
        ["0.1", "1/8/3", "1"],
      ],
      b,
      ...[
        ["0.0", "2/1", "4"],
        ["0.0", "2/3", "1"],
      ],
      ...[
        ["0.1", "2/7/1", "4"],
        ["0.1", "2/7/3", "1"],
      ],
    ])
    expect(last).toEqual([
      ...[total, a],
      ...[
        ["0.0", "1/7/3", "3"],
        ["0.0", "1/8/3", "1"],
      ],
      ...[["0.1", "1/3", "4"]],
      b,
      ...[
        ["0.0", "2/7/1", "4"],
        ["0.0", "2/7/3", "1"],
      ],
      ...[
        ["0.1", "2/1", "4"],
        ["0.1", "2/3", "1"],
      ],
    ])
  })

  // Мутація: глибина за довжиною ключа — рядок пари читається вкладеним у
  // сусіда: лишає його або відпадає з ним.
  it("a filter by a measure of the part keeps the parents alone, of a field — drops its rows alone", async () => {
    const keys = (rows: unknown[][]) => rows.map(([, key]) => key)
    const part = await siblings({}, { filters: [over("2")] })
    expect(keys(part.first)).toEqual([
      ...["", "1", "1/3", "1/7/3"],
      ...["2", "2/1", "2/7/1"],
    ])
    expect(keys(part.last)).toEqual([
      ...["", "1", "1/7/3", "1/3"],
      ...["2", "2/7/1", "2/1"],
    ])
    // Лише рядок пари: сусід перед ним умови не має.
    const narrow = await siblings(
      {},
      { filters: [{ where: { attribute: closing(), op: "eq", value: "3" } }] }
    )
    expect(keys(narrow.first)).toEqual(["", "1", "1/7/3"])
    expect(keys(narrow.last)).toEqual(["", "1", "1/7/3"])

    const single = await siblings({ single: { filters: [over("99")] } })
    expect(keys(single.first)).toEqual([
      ...["", "1", "1/7/3", "1/8/3"],
      ...["2", "2/7/1", "2/7/3"],
    ])
    expect(keys(single.last)).toEqual(keys(single.first))
    const double = await siblings({ pair: { filters: [over("3")] } })
    expect(keys(double.first)).toEqual([
      ...["", "1", "1/3"],
      ...["2", "2/1", "2/3", "2/7/1"],
    ])
    expect(keys(double.last)).toEqual([
      ...["", "1", "1/3"],
      ...["2", "2/7/1", "2/1", "2/3"],
    ])
  })

  // Мутація: глибину батька беруть за ключем — він наче не вище за показану дитину.
  it("a row of two fields stays over a shown row under it", async () => {
    const { result } = await formed(
      [
        {
          rows: [pair(["company", "item"], { rows: [field("month")] })],
          filters: [over("2")],
        },
      ],
      [
        [
          ["company", "item", "month"],
          [
            [{}, "3"],
            [{ company: A, item: B }, "1"],
            [{ company: A, item: B, month: JAN }, "3"],
            [{ company: A, item: B, month: FEB }, "1"],
            [{ company: A, item: C }, "2"],
          ],
        ],
      ]
    )
    expect(sheet(result).rows).toEqual([
      ["", "", "3"],
      ["0", "1/2", "1"],
      ["0.0", `1/2/${JAN}`, "3"],
    ])
  })

  // Мутація: рівні ріже за групами — база рахувала б і рядок самої компанії.
  it("the database is asked for no level inside a row", async () => {
    const { sent } = await formed(
      [{ rows: [pair(["company", "item"], { rows: [field("month")] })] }],
      [[["company", "item", "month"], [[{}, "1"]]]]
    )
    const month = `pg_catalog.date_trunc('month', t."period"::pg_catalog.timestamp)::pg_catalog.date`
    expect(setsOf(sent)).toEqual([
      `(t."org_id", t."item_id", ${month}), (t."org_id", t."item_id"), ()`,
    ])
  })

  it("columns take several fields as rows do", async () => {
    const { result, sent } = await formed(
      [{ rows: [], cols: [pair(["company", "item"]), field("company")] }],
      [
        [
          ["company", "item"],
          [
            [{}, "3"],
            [{ company: B, item: A }, "2"],
            [{ company: A, item: C }, "1"],
          ],
        ],
        [
          ["company"],
          [
            [{}, "3"],
            [{ company: B }, "2"],
          ],
        ],
      ]
    )
    expect(setsOf(sent)[0]).toBe(`(t."org_id", t."item_id"), ()`)
    expect(sheet(result)).toEqual({
      columns: [
        ["", ""],
        ["0", "1/3"],
        ["0", "2/1"],
        ["1", "2"],
      ],
      rows: [["", "", "3", "1", "2", "2"]],
    })
  })

  it("rows of one document of a pair stand by the other field", async () => {
    const { result } = await formed(
      [{ rows: [pair(["recorder", "item"])] }],
      [
        [
          ["recorder", "item"],
          [
            [{}, "6"],
            [{ recorder: R1, item: B }, "1", 2],
            [{ recorder: R2, item: A }, "2", 1],
            [{ recorder: R1, item: A }, "3", 2],
          ],
        ],
      ]
    )
    expect(sheet(result).rows).toEqual([
      ["", "", "6"],
      ["0", "8/1", "2"],
      ["0", "7/1", "3"],
      ["0", "7/2", "1"],
    ])
  })

  const resolvedOf = (
    parts: ReportSettings["parts"],
    change: Partial<ReportSettings> = {},
    of = catalog
  ) => {
    const resolved = prepareReport(of, "user", {
      report: report().id,
      settings: {
        variant: report().variants[0]!.id,
        period: { from: "2026-01-01", to: null },
        ...{ parts, measures: [closing()], ...change },
      },
    })
    if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
    return resolved
  }

  // Мутація: вузол місяця беруть за номером його групи, і сусіди під ним не
  // впізнають спільного місяця.
  it("siblings in a period under a row of two fields end at one movement", () => {
    const at = (step: "day" | "quarter"): ReportNode => ({
      ...field("month"),
      step,
    })
    const resolved = resolvedOf([
      {
        rows: [
          pair(["company", "item"], {
            rows: [{ ...field("month"), rows: [at("day"), at("quarter")] }],
          }),
        ],
      },
    ])
    const [one] = resolved.parts
    const crossings = one!.rows.chains.map((row) =>
      reportCrossing(resolved, one!, row, one!.cols.chains[0]!)
    )
    expect(
      crossings.map(({ sharesPeriods, time, rowGroups }) => ({
        ...{ sharesPeriods, rowGroups },
        periodicity: time?.periodicity,
      }))
    ).toEqual([
      { sharesPeriods: true, rowGroups: 4, periodicity: "day" },
      { sharesPeriods: true, rowGroups: 4, periodicity: "day" },
    ])
  })

  // Мутація: відбір на другому полі або на обох.
  it("the filter of the node stands on its first field, in the row and in its chain", () => {
    const where = {
      attribute: field("item").field,
      op: "isNull" as const,
    }
    const resolved = resolvedOf([
      { rows: [pair(["company", "item"], { filters: [{ where }] })] },
    ])
    const { nodes, chains } = resolved.parts[0]!.rows
    const filtered = [
      [field("company").field, true],
      [field("item").field, false],
    ]
    for (const groups of [nodes[0]!.groups, chains[0]!.levels.flat()])
      expect(
        groups.map((group) => [group.field, group.where !== undefined])
      ).toEqual(filtered)
  })

  // Умова Щ6. Мутації: у клітинки видно лише перше поле вузла — свого чи того,
  // що під нею.
  it("a cell sees every field of its node and of those under it", async () => {
    const only = structuredClone(catalog)
    for (const one of only.reports![0]!.measures)
      if ("value" in one && one.id === closing())
        one.onlyBy = [field("item").field]
    const { result } = await formed(
      [{ rows: [pair(["company", "item"])] }],
      [
        [
          ["company", "item"],
          [
            [{}, "1"],
            [{ company: A, item: B }, "1"],
          ],
        ],
      ],
      {},
      only
    )
    expect(sheet(result).rows).toEqual([
      ["", "", "notApplicable"],
      ["0", "1/2", "1"],
    ])

    // Документ із товаром в одному рядку складає свій залишок, а документ над
    // парою полів, що не є часом, — ні.
    const [own, above] = [
      await formed(
        [{ rows: [pair(["recorder", "item"])] }],
        [
          [
            ["recorder", "item"],
            [
              [{}, "1"],
              [{ recorder: R1, item: A }, "1", 1],
            ],
          ],
        ]
      ),
      await formed(
        [{ rows: [node("recorder", pair(["company", "item"]))] }],
        [
          [
            ["recorder", "company", "item"],
            [
              [{}, "1"],
              [{ recorder: R1 }, "1", 1],
              [{ recorder: R1, company: B, item: A }, "1", 1],
            ],
          ],
        ]
      ),
    ]
    expect(sheet(own.result).rows[1]).toEqual(["0", "7/1", "1"])
    expect(sheet(above.result).rows.slice(1)).toEqual([
      ["0", "7", "notApplicable"],
      ["0.0", "7/2/1", "1"],
    ])

    // За відбору документа так само й місяць: товар у рядку «Документ, Товар» —
    // друге його поле.
    const { result: held } = await formed(
      [{ rows: [node("month", pair(["recorder", "item"]))] }],
      [
        [
          ["month", "recorder", "item"],
          [
            [{}, "1"],
            [{ month: JAN }, "1"],
            [{ month: JAN, recorder: R1, item: A }, "1", 1],
          ],
        ],
      ],
      {
        filters: [
          {
            where: {
              attribute: field("recorder").field,
              op: "eq",
              value: { type: "Document.Sale", id: R1 },
            },
          },
        ],
      }
    )
    expect(sheet(held).rows).toEqual([
      ["", "", "1"],
      ["0", JAN, "notApplicable"],
      ["0.0", `${JAN}/7/1`, "1"],
    ])
  })

  // Мутація: пара тримає межу за вузлом, що довший за її місце.
  it("a shared row of two fields goes into the bound once", async () => {
    const { sent } = await formed(
      [
        {
          rows: [
            pair(["company", "item"], {
              rows: [field("month"), field("recorder")],
            }),
          ],
        },
      ],
      [
        [
          ["company", "item", "month"],
          [
            [{}, "3"],
            [{ company: A, item: B }, "1"],
            [{ company: A, item: C }, "2"],
            [{ company: A, item: B, month: JAN }, "1"],
          ],
        ],
        [["company", "item", "recorder"], [[{}, "3"]]],
      ]
    )
    expect(sent[0]!.params).toContain("10001")
    // Чотири пари, з них три спільні: підсумок і два рядки пари.
    expect(sent[1]!.params).toContain("10000")
  })
})
