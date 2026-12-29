import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import type {
  Filter,
  ReportResult,
  ReportSettings,
  RuntimeCatalog,
} from "simetra/model"
import { kitchenSink } from "../../compiler/__tests__/fixtures/kitchen-sink"
import { uuid } from "../../compiler/__tests__/helpers"
import type { ReadStatement } from "../read"
import { prepareReport } from "../report"
import { reportResult } from "../report-result"
import { nested } from "../../model/__tests__/report-tree"

/**
 * Порядок рядків звіту й назви посилань проти літеральних списків (спека
 * звітів §5.4 «Порядок»). Unit, бо порядок складає сервер над відповіддю бази;
 * чи бачить читач рядок довідника, доводить DB-тест designer `report-numbers`.
 */

const FIELDS = {
  item: "item_id",
  rating: "place_rating",
  mood: "place_sku",
  note: "place_note",
  amount: "place_amount",
  owner: "place_owner_id",
  seen: "place_seen",
  token: "place_token",
  active: "place_active",
} as const
type Field = keyof typeof FIELDS

let catalog: RuntimeCatalog
beforeAll(async () => {
  catalog = structuredClone(
    buildRuntimeCatalog((await compile(kitchenSink())).model!)
  )
  const report = catalog.reports![0]!
  const [source] = report.sources
  const { columns } = catalog
    .registers!.find((r) => r.id === source!.register)!
    .virtualTables.find((t) => t.kind === source!.virtualTable)!
  // Перерахування: порядок метаданих — не абетка ні імен, ні міток.
  Object.assign(
    columns.find((c) => c.column === FIELDS.mood)!,
    {
      type: "Ref",
      maxLength: undefined,
      enumValues: [
        { name: "Low", label: "z_low" },
        { name: "High", label: "a_high" },
        { name: "Calm", label: "m_calm" },
      ],
    }
  )
  // Документ серед власників: зветься номером і має дату.
  columns
    .find((c) => c.column === FIELDS.owner)!
    .pair!.targets.push({
      object: { kind: "Document", name: "Sale" },
      label: "sale",
    })
  report.fields = Object.entries(FIELDS).map(([name, column], i) => ({
    ...report.fields[0]!,
    id: uuid(700_000 + i),
    name,
    from: [
      {
        source: source!.id,
        attribute: columns.find((c) => c.column === column)!.name,
        column,
      },
    ],
  }))
  // Без `onlyBy`, що називає поле, якого тут уже немає.
  for (const measure of report.measures)
    if ("onlyBy" in measure) delete measure.onlyBy
})

const report = () => catalog.reports![0]!
const field = (name: Field) => report().fields.find((f) => f.name === name)!.id
const measure = (name: string) =>
  report().measures.find((m) => m.name === name)!.id

type Row = [key: Record<string, unknown>, value?: string | null]
type Order = [by: string, direction: "asc" | "desc"][]

/**
 * Рядки результату: ключ і значення показника `closing`. Рівень рядка — число
 * його колонок; `names` — видимі цілі за видом.
 */
async function formed(
  groups: Field[],
  rows: Row[],
  order: Order = [],
  names: Record<
    string,
    Record<string, string | null | { name: string; date: string | null }>
  > = {},
  shown = "closing",
  // Скільки останніх груп — групи колонок.
  cols = 0,
  filters: Filter[] = [],
  // Усі групи — поля одного рядка.
  isOneRow = false
) {
  const named = groups.map((name) => ({ field: field(name) }))
  const settings: ReportSettings = {
    variant: report().variants[0]!.id,
    period: { from: null, to: null },
    parts: [
      {
        rows: isOneRow
          ? [{ ...named[0]!, with: named.slice(1) }]
          : nested(...named.slice(0, groups.length - cols)),
        ...(cols === 0 ? {} : { cols: nested(...named.slice(-cols)) }),
      },
    ],
    measures: [measure(shown)],
    order: order.map(([by, direction]) => ({ by, direction })),
    ...(filters.length === 0
      ? {}
      : { filters: filters.map((where) => ({ where })) }),
  }
  const resolved = prepareReport(catalog, "user", {
    report: report().id,
    settings,
  })
  if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
  const sent: ReadStatement[] = []
  const all = [measure("closing"), measure("growth"), measure("opening")]
  const result = await reportResult(
    catalog,
    resolved,
    { now: "" },
    { from: null, to: null },
    new Map(),
    (statement) => {
      sent.push(statement)
      if (!statement.text.includes("count(*)")) {
        const target = /FROM "public"\."(\w+)"/.exec(statement.text)![1]!
        const asked = statement.params[0]!.slice(1, -1).split(",")
        return Promise.resolve(
          Object.entries(names[target] ?? {})
            .filter(([id]) => asked.includes(id))
            .map(([id, one]) =>
              one === null || typeof one === "string"
                ? { id, name: one }
                : statement.text.includes(" AS date ")
                  ? { id, ...one }
                  : { id, name: one.name }
            )
        )
      }
      const wanted = all.filter((id) => statement.text.includes(`'${id}'`))
      const absent = Object.fromEntries(
        groups.flatMap((g) => [
          [FIELDS[g], null],
          ...(g === "owner" ? [["place_owner_type", null]] : []),
        ])
      )
      return Promise.resolve(
        rows.map(([key, value = "1"]) => ({
          key: JSON.stringify({ ...absent, ...key }),
          n: "1",
          level: String(
            groups.reduce((n, g) => n * 2 + (FIELDS[g] in key ? 0 : 1), 0)
          ),
          sum: JSON.stringify(
            Object.fromEntries(wanted.map((id) => [id, value]))
          ),
        }))
      )
    }
  )
  if ("error" in result) throw new Error(JSON.stringify(result.error))
  return { result, sent }
}

const keys = ({ parts }: ReportResult) =>
  parts[0]!.rows.map(({ key }) =>
    key
      .map((value) =>
        value.type === "value"
          ? String(value.value)
          : value.type === "ref"
            ? (value.presentation ?? `#${value.id.slice(-1)}`)
            : value.type === "hiddenRef"
              ? `?${value.id.slice(-1)}`
              : "∅"
      )
      .join("/")
  )
const orderOf = async (...args: Parameters<typeof formed>) =>
  keys((await formed(...args)).result)
const by = (name: Field, values: unknown[]): Row[] => [
  ...values.map((value): Row => [{ [FIELDS[name]]: value }]),
  [{}],
]

const [I1, I2, I3, I4, I5, I6] = [1, 2, 3, 4, 5, 6].map(uuid) as [
  string,
  string,
  string,
  string,
  string,
  string,
]

it("a reference goes by its name, a numeric code as a number; without a name, hidden and empty have their places", async () => {
  const rows = by("item", [null, I1, I2, I3, I4, I5, I6])
  // Сховані мають найменші `id`; I5 видима, але назви не має.
  const names = { item: { [I3]: "10", [I4]: "9", [I5]: null, [I6]: "100" } }
  expect(await orderOf(["item"], rows, [], names)).toEqual([
    "",
    "9",
    "10",
    "100",
    "#5",
    "?1",
    "?2",
    "∅",
  ])
  expect(
    await orderOf(["item"], rows, [[field("item"), "desc"]], names)
  ).toEqual(["", "∅", "100", "10", "9", "#5", "?1", "?2"])
})

it("one statement reads the names of a kind, whatever the number of its rows", async () => {
  const ids = Array.from({ length: 150 }, (_, i) => uuid(i + 1))
  const { sent } = await formed(["item"], by("item", ids), [], {
    item: Object.fromEntries(ids.map((id, i) => [id, String(i)])),
  })
  expect(sent).toHaveLength(2)
  expect(sent[1]!.params).toEqual([`{${ids.join(",")}}`])
})

it("targets of different kinds stand by the label of the kind", async () => {
  const { pair } = catalog
    .registers!.flatMap((r) => r.virtualTables.flatMap((t) => t.columns))
    .find((c) => c.column === FIELDS.owner)!
  const [first, second] = pair!.targets.map((t) => t.label).sort()
  const row = (label: string, id: string): Row => [
    { place_owner_type: label, place_owner_id: id },
  ]
  const names = { [first!]: { [I1]: "9" }, [second!]: { [I2]: "1", [I3]: "2" } }
  expect(
    await orderOf(
      ["owner"],
      [row(second!, I3), row(second!, I2), row(first!, I1), [{}]],
      [],
      names
    )
  ).toEqual(["", "9", "1", "2"])
})

it("a document called by its number has its date; a hidden one and one called otherwise have none", async () => {
  const row = (id: string): Row => [
    { place_owner_type: "sale", place_owner_id: id },
  ]
  const date = "2026-12-05T09:00:00+00:00"
  const names = {
    sale: { [I1]: { name: "7", date }, [I3]: { name: "8", date: null } },
  }
  const ownersOf = async () => {
    const rows = [row(I1), row(I2), row(I3), [{}] as Row]
    const { result, sent } = await formed(["owner"], rows, [], names)
    expect(sent).toHaveLength(2)
    return result.parts[0]!.rows.slice(1).map(({ key }) => key[0]!)
  }
  const ref = { kind: "Document", name: "Sale" }
  const bare = [
    { type: "ref", ref, id: I1, presentation: "7" },
    { type: "ref", ref, id: I3, presentation: "8" },
    { type: "hiddenRef", ref, id: I2 },
  ]
  expect(await ownersOf()).toEqual([{ ...bare[0], date }, bare[1], bare[2]])

  const sale = catalog.objects.find(
    (o) => o.kind === "Document" && o.name === "Sale"
  )!
  const { presentation } = sale
  const other = sale.attributes.find((a) => a.name === "date")!
  try {
    sale.presentation = { ...presentation!, attribute: other.name }
    expect(await ownersOf()).toEqual(bare)
  } finally {
    sale.presentation = presentation
  }
})

it("an enumeration comes by its logical name, in the order of the metadata", async () => {
  const rows = by("mood", ["a_high", "m_calm", "z_low"])
  expect(await orderOf(["mood"], rows)).toEqual(["", "Low", "High", "Calm"])
  expect(await orderOf(["mood"], rows, [[field("mood"), "desc"]])).toEqual([
    "",
    "Calm",
    "High",
    "Low",
  ])
})

it.each<[Field, unknown[], string[]]>([
  ["rating", [10, null, 9, -1], ["-1", "9", "10", "∅"]],
  ["amount", ["10.50", "9.00", "-1.00"], ["-1.00", "9.00", "10.50"]],
  ["note", ["b", "A", "a"], ["a", "A", "b"]],
  [
    "seen",
    ["2026-02-01T00:00:00Z", "2025-12-31T00:00:00+00:00"],
    ["2025-12-31T00:00:00.000000Z", "2026-02-01T00:00:00.000000Z"],
  ],
  ["active", [true, false], ["false", "true"]],
  ["token", [I2, I1], [I1, I2]],
])("a value of %s goes by its type", async (name, values, expected) => {
  expect(await orderOf([name], by(name, values))).toEqual(["", ...expected])
})

it("a measure goes by its number; no number is last both ways; equal ones by the field", async () => {
  const rows: Row[] = [
    [{ place_rating: 1 }, "10.00"],
    [{ place_rating: 2 }, null],
    [{ place_rating: 5 }, "9.00"],
    [{ place_rating: 4 }, "9.00"],
    [{ place_rating: 3 }, "-20.00"],
    [{}, "0.00"],
  ]
  const order = (direction: "asc" | "desc"): Order => [
    [measure("growth"), direction],
  ]
  expect(await orderOf(["rating"], rows, order("asc"), {}, "growth")).toEqual([
    "",
    "3",
    "4",
    "5",
    "1",
    "2",
  ])
  expect(await orderOf(["rating"], rows, order("desc"), {}, "growth")).toEqual([
    "",
    "1",
    "4",
    "5",
    "3",
    "2",
  ])
  // Непоказаний показник упорядковує, але клітинки не має.
  const { result } = await formed(["rating"], rows, order("desc"))
  expect(keys(result)).toEqual(["", "1", "4", "5", "3", "2"])
  expect(result.parts[0]!.columns).toHaveLength(1)
  expect(result.parts[0]!.rows.every(({ cells }) => cells.length === 1)).toBe(
    true
  )
})

it("children stay under their parent, each level in the same order", async () => {
  const row = (rating: number, amount?: string, value?: string): Row => [
    {
      place_rating: rating,
      ...(amount === undefined ? {} : { place_amount: amount }),
    },
    value,
  ]
  const rows = [
    row(1, "1.00", "5"),
    row(2, "1.00", "70"),
    row(1, "2.00", "6"),
    row(2, "2.00", "3"),
    row(1, undefined, "11"),
    row(2, undefined, "73"),
    [{}, "84"] as Row,
  ]
  expect(
    await orderOf(["rating", "amount"], rows, [[measure("closing"), "desc"]])
  ).toEqual(["", "2", "2/1.00", "2/2.00", "1", "1/2.00", "1/1.00"])
})

// Екран зводить шапку за рівністю ключів, тож запис одного ключа — один.
it("one decimal key with another number of zeros is one parent, written one way", async () => {
  const rows: Row[] = [
    [{ place_amount: "1.0", place_rating: 1 }],
    [{ place_amount: "1.000", place_rating: 2 }],
    [{ place_amount: "1.00" }],
    [{}],
  ]
  const groups: Field[] = ["amount", "rating"]
  const paths = ["", "1.0", "1.0/1", "1.0/2"]
  expect(await orderOf(groups, rows)).toEqual(paths)
  const { result } = await formed(groups, rows, [], {}, "closing", 2)
  expect(
    result.parts[0]!.columns.map(({ path }) =>
      path
        .map((value) => (value.type === "value" ? value.value : "?"))
        .join("/")
    )
  ).toEqual(paths)
})

// Умова Щ7. Мутації: порядок лише за першим полем; хвіст лише з першого; значення
// поля беруть з кінця ключа.
it("any field of a row orders it, and those the order does not name end it", async () => {
  const row = (rating: number, item: string, note: string, value: string) =>
    [
      { place_rating: rating, item_id: item, place_note: note },
      value,
    ] satisfies Row
  const rows = [
    row(2, I2, "a", "1"),
    row(1, I2, "b", "1"),
    row(2, I1, "b", "5"),
    row(1, I1, "b", "2"),
    row(1, I2, "a", "2"),
    [{}, "11"] as Row,
  ]
  const names = { item: { [I1]: "3", [I2]: "4" } }
  const ordered = (...order: Order) =>
    orderOf(
      ["rating", "item", "note"],
      rows,
      order,
      names,
      "closing",
      0,
      [],
      true
    )
  expect(await ordered()).toEqual([
    ...["", "1/3/b", "1/4/a", "1/4/b", "2/3/b", "2/4/a"],
  ])
  expect(await ordered([field("rating"), "desc"])).toEqual([
    ...["", "2/3/b", "2/4/a", "1/3/b", "1/4/a", "1/4/b"],
  ])
  expect(await ordered([field("item"), "desc"])).toEqual([
    ...["", "1/4/a", "1/4/b", "2/4/a", "1/3/b", "2/3/b"],
  ])
  expect(
    await ordered([field("note"), "asc"], [field("rating"), "desc"])
  ).toEqual(["", "2/4/a", "1/4/a", "2/3/b", "1/3/b", "1/4/b"])
  expect(await ordered([measure("closing"), "asc"])).toEqual([
    ...["", "1/4/b", "2/4/a", "1/3/b", "1/4/a", "2/3/b"],
  ])
})

it("a field the report does not group by has no effect", async () => {
  const rows = by("rating", [2, 1])
  expect(await orderOf(["rating"], rows, [[field("note"), "desc"]])).toEqual([
    "",
    "1",
    "2",
  ])
})

// Мутації: показник упорядковує й колонки; пари зводить сирий текст ключа.
it("a measure orders the rows by their total and never the columns; a field orders both", async () => {
  const pair = (rating?: number, amount?: string, value?: string): Row => [
    {
      ...(rating === undefined ? {} : { place_rating: rating }),
      ...(amount === undefined ? {} : { place_amount: amount }),
    },
    value,
  ]
  const rows = [
    pair(1, "2.0", "9"),
    pair(2, "1.0", "4"),
    pair(2, "2.0", "3"),
    // Перша колонка впорядкувала б рядки навпаки.
    pair(1, "1.0", "-7"),
    pair(3, "1.0", "0"),
    pair(1, undefined, "2"),
    pair(2, undefined, "7"),
    pair(3, undefined, "0"),
    pair(undefined, "2.00", "12"),
    pair(undefined, "1.00", "-3"),
    pair(undefined, undefined, "9"),
  ]
  const sheet = async (order: Order) => {
    const { result } = await formed(
      ["rating", "amount"],
      rows,
      order,
      {},
      "closing",
      1
    )
    const { columns } = result.parts[0]!
    return [
      columns.map(({ path: [part] }) =>
        part?.type === "value" ? part.value : ""
      ),
      ...result.parts[0]!.rows.map(({ key, cells }) => [
        key[0]?.type === "value" ? key[0].value : "",
        ...cells.map((cell) =>
          "value" in cell ? cell.value : `?${cell.missing}`
        ),
      ]),
    ]
  }
  expect(await sheet([[measure("closing"), "desc"]])).toEqual([
    ["", "1.00", "2.00"],
    ["", "9", "-3", "12"],
    ["2", "7", "4", "3"],
    ["1", "2", "-7", "9"],
    // Пари немає, хоч нуль поруч — число.
    ["3", "0", "0", "?none"],
  ])
  expect((await sheet([[field("amount"), "desc"]]))[0]).toEqual([
    "",
    "2.00",
    "1.00",
  ])
})

describe("a filter by a measure", () => {
  const over = (value: string, name = "closing"): Filter => ({
    attribute: measure(name),
    op: "gt",
    value,
  })
  const list = async (
    rows: Row[],
    filters: Filter[],
    shown = "closing",
    order: Order = []
  ) => {
    const { result } = await formed(
      ["rating", "note"],
      rows,
      order,
      {},
      shown,
      0,
      filters
    )
    return { keys: keys(result), part: result.parts[0]! }
  }
  const row = (rating: number, note?: string, value?: string | null): Row => [
    {
      place_rating: rating,
      ...(note === undefined ? {} : { place_note: note }),
    },
    value,
  ]

  // Мутації: батька судить лише його число; показаним вважається й дядько.
  it("keeps a parent over a shown child, drops the rest and leaves the totals", async () => {
    const rows = [
      row(1, "a", "10"),
      row(1, "b", "-9"),
      // Батько не проходить, а дитина проходить.
      row(1, undefined, "1"),
      row(2, "a", "2"),
      row(2, undefined, "2"),
      row(3, "a", "-1"),
      row(3, "b", "7"),
      row(3, undefined, "6"),
      row(4, "a", "3"),
      row(4, "b", "4"),
      // Батько проходить без жодної дитини.
      row(4, undefined, "7"),
      [{}, "16"] as Row,
    ]
    const { keys: found, part } = await list(rows, [over("5")])
    expect(found).toEqual(["", "1", "1/a", "3", "3/b", "4"])
    expect(part.rows.map(({ cells }) => cells)).toEqual(
      ["16", "1", "10", "6", "7", "7"].map((value) => [{ value }])
    )
    const none = await list(rows, [over("100")])
    expect(none.keys).toEqual([""])
    expect(none.part.rows[0]!.cells).toEqual([{ value: "16" }])
    expect(none.part.columns).toHaveLength(1)
  })

  it("a measure the part does not show filters it and has no column", async () => {
    const rows = [
      row(1, undefined, "1"),
      row(2, undefined, "9"),
      [{}, "10"] as Row,
    ]
    const { keys: found, part } = await list(rows, [over("5")], "opening")
    expect(found).toEqual(["", "2"])
    expect(part.columns.map((one) => one.measure)).toEqual([measure("opening")])
  })

  // Мутація: `isNull` вважає клітинку без числа порожньою.
  it("a row without a number passes neither a condition nor its negation", async () => {
    const rows = [
      row(1, undefined, null),
      row(2, undefined, "9"),
      [{}, "10"] as Row,
    ]
    const isNull: Filter = { attribute: measure("growth"), op: "isNull" }
    const by = async (filter: Filter) =>
      (await list(rows, [filter], "growth")).keys
    expect(await by(isNull)).toEqual([""])
    expect(await by({ not: isNull })).toEqual(["", "2"])
    expect(await by({ not: over("100", "growth") })).toEqual(["", "2"])
    expect(await by({ not: over("5", "growth") })).toEqual([""])
  })

  // Мутації: судить будь-яка колонка; колонки — після відбору.
  it("judges the total column, and the columns stay as the data gives them", async () => {
    const pair = (rating?: number, amount?: string, value?: string): Row => [
      {
        ...(rating === undefined ? {} : { place_rating: rating }),
        ...(amount === undefined ? {} : { place_amount: amount }),
      },
      value,
    ]
    const { result } = await formed(
      ["rating", "amount"],
      [
        pair(1, "1.0", "50"),
        pair(1, "2.0", "-49"),
        pair(1, undefined, "1"),
        pair(2, "1.0", "9"),
        pair(2, undefined, "9"),
        pair(undefined, "1.0", "59"),
        pair(undefined, "2.0", "-49"),
        pair(undefined, undefined, "10"),
      ],
      [],
      {},
      "closing",
      1,
      [over("5")]
    )
    expect(keys(result)).toEqual(["", "2"])
    expect(result.parts[0]!.columns.map(({ path }) => path.length)).toEqual([
      0, 1, 1,
    ])
    expect(result.parts[0]!.rows.map(({ cells }) => cells)).toEqual([
      [{ value: "10" }, { value: "59" }, { value: "-49" }],
      [{ value: "9" }, { value: "9" }, { missing: "none" }],
    ])
  })
})
