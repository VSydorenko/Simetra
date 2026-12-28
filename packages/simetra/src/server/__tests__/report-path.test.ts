import { beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import type {
  Filter,
  ReportResult,
  ReportSettings,
  RuntimeCatalog,
} from "simetra/model"
import {
  PATH_FIELD,
  reportPathFiles,
} from "../../compiler/__tests__/fixtures/report-path"
import { uuid } from "../../compiler/__tests__/helpers"
import type { ReadStatement } from "../read"
import { prepareReport } from "../report"
import { judgeReport } from "../report-access"
import { reportResult } from "../report-result"
import { nested } from "../../model/__tests__/report-tree"

// Поле звіту через посилання (спека звітів §5.4): текст оператора, імена й
// ключі. Unit, бо все це складає сервер; числа й RLS доводить DB-тест designer
// `report-path`.

/** Друге поле за тим самим виміром: батько товару. */
const PARENT = uuid(791_010)
const RATING = uuid(791_011)
const ORG = uuid(1)
const NOW = "2026-03-02T00:00:00.000000Z"

let catalog: RuntimeCatalog
beforeAll(async () => {
  catalog = structuredClone(
    buildRuntimeCatalog((await compile(reportPathFiles())).model!)
  )
  const { fields } = catalog.reports![0]!
  const path = fields.find(({ id }) => id === PATH_FIELD)!
  const [through] = path.from[0]!.through!
  const target = catalog.objects.find(({ id }) => id === through!.object)!
  for (const [id, attribute, column] of [
    [PARENT, "parent", "parent_id"],
    [RATING, "itemAmount", "item_amount"],
  ] as const)
    fields.push({
      ...path,
      ...{ id, name: attribute },
      from: [
        {
          ...path.from[0]!,
          through: [
            {
              ...{ object: target.id, column },
              attribute: target.attributes.find((a) => a.name === attribute)!
                .id!,
            },
          ],
        },
      ],
    })
})

const report = (of = catalog) => of.reports![0]!
const field = (name: string) => report().fields.find((f) => f.name === name)!.id
const SKU = PATH_FIELD
const isNull = (attribute: string): Filter => ({ attribute, op: "isNull" })

const resolvedOf = (
  groups: string[],
  {
    where,
    order,
    of = catalog,
  }: {
    where?: Filter
    order?: ReportSettings["order"]
    of?: RuntimeCatalog
  } = {}
) => {
  const resolved = prepareReport(of, "user", {
    report: report().id,
    settings: {
      variant: report().variants[0]!.id,
      period: { from: null, to: null },
      parts: [{ rows: nested(...groups.map((id) => ({ field: id }))) }],
      measures: [report().measures.find((m) => m.name === "opening")!.id],
      ...(where === undefined ? {} : { filters: [{ where }] }),
      ...(order === undefined ? {} : { order }),
    },
  })
  if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
  return resolved
}

async function formed(
  resolved: ReturnType<typeof resolvedOf>,
  rows: Record<string, unknown>[] = [],
  of = catalog
) {
  const sent: ReadStatement[] = []
  const result = (await reportResult(
    of,
    resolved,
    { now: NOW, scopes: [ORG] },
    { from: null, to: null },
    (statement) => {
      if (!statement.text.includes("count(*)")) return Promise.resolve([])
      sent.push(statement)
      return Promise.resolve(rows)
    }
  )) as ReportResult
  return { text: sent[0]!.text, result }
}

// Поки рушій знає один крок (завдання 2 #1716): число з довшого шляху було б
// хибним. Мутація: запит бере `reportFields` без звуження.
describe("a path the engine cannot follow yet", () => {
  const LONG = uuid(791_012)
  it.each([
    "a path of the person",
    "a path of one step",
    "a declared field",
    "a path of no such attribute",
  ])("%s is refused at its place", (what) => {
    const of = structuredClone(catalog)
    const own = report(of)
    const path = own.fields.find(({ id }) => id === PATH_FIELD)!
    const [from] = path.from
    const [sku] = from!.through!
    const parent = own.fields.find(({ id }) => id === PARENT)!.from[0]!
      .through![0]!
    own.fields.push({
      ...{ ...path, id: LONG, name: "long" },
      from: [{ ...from!, through: [parent, sku!] }],
    })
    const ref = {
      "a declared field": LONG,
      "a path of no such attribute": `${from!.dimension}/${uuid(99)}`,
      "a path of one step": `${from!.dimension}/${sku!.attribute}`,
      "a path of the person": [
        ...[from!.dimension, parent.attribute, sku!.attribute],
      ].join("/"),
    }[what]!
    const [SUM] = own.measures.map((m) => m.id)
    const refusal = (part: object) => {
      const got = prepareReport(of, "user", {
        report: own.id,
        settings: {
          variant: own.variants[0]!.id,
          period: { from: null, to: null },
          ...{ parts: [{ rows: [] }], measures: [SUM], ...part },
        },
      })
      return "error" in got ? [got.error.code, got.error.path] : undefined
    }
    expect([
      refusal({ parts: [{ rows: [{ field: ref }] }] }),
      refusal({ parts: [{ rows: [], cols: [{ field: ref }] }] }),
      refusal({ filters: [{ where: { not: isNull(ref) } }] }),
      refusal({ order: [{ by: ref, direction: "asc" }] }),
    ]).toEqual(
      [
        "parts.0.rows.0.field",
        "parts.0.cols.0.field",
        "filters.0.where.not.attribute",
        "order.0.by",
      ].map((path) => ["command.invalid", `settings.${path}`])
    )
  })
})

describe("the statement", () => {
  it("joins a dimension once, after both reads are folded, and folds again by the key with the flag", async () => {
    const { text } = await formed(resolvedOf([SKU, PARENT]))
    expect(text.match(/ LEFT JOIN /g)).toHaveLength(1)
    expect(text).toContain(
      `t GROUP BY t.d0) t LEFT JOIN "public"."item" r0 ON r0."id" = t.d0) t` +
        ` GROUP BY t.c0_0, t.h0, t.c1_0, t.h1)`
    )
    expect(text).toContain(`(t.d0 IS NOT NULL AND r0."id" IS NULL) AS h0`)
    // Ключ рівня — значення разом з ознакою, і сама ознака у відповіді.
    expect(text).toContain(`(t."${SKU}", t."${SKU}_hidden")`)
    expect(text).toContain(
      `jsonb_build_object('${SKU}', t."${SKU}_hidden", '${PARENT}', t."${PARENT}_hidden")::text AS hidden`
    )
  })

  // Мутації: гілку «і» без такого поля відкладено; `or` розбито на гілки.
  it("keeps a branch without such a field in both reads and judges the rest after the join", async () => {
    const [item, company] = [field("item"), field("company")]
    const either: Filter = { or: [isNull(SKU), isNull(company)] }
    const { text } = await formed(
      resolvedOf([SKU], {
        where: { and: [isNull(item), { and: [either, isNull(company)] }] },
      })
    )
    const source = `WHERE (t."item_id" IS NULL AND t."org_id" IS NULL) AND t."org_id" = ANY (`
    expect(text.split(source)).toHaveLength(3)
    // Вимір відбору доживає до нього, а в ключ групи не йде.
    expect(text).toContain(
      ` WHERE ((CASE WHEN NOT t."h0" THEN t."c0_0" IS NULL ELSE NULL END) OR t."d1" IS NULL)` +
        ` GROUP BY t.c0_0, t.h0)`
    )
  })

  it("a filter by such a field alone joins it; without one nothing is joined", async () => {
    const item = field("item")
    const { text } = await formed(
      resolvedOf([item], { where: { not: isNull(PARENT) } })
    )
    expect(text).toContain(
      ` WHERE NOT ((CASE WHEN NOT t."h0" THEN t."c0_0" IS NULL ELSE NULL END)) GROUP BY t.d0)`
    )
    expect(text).not.toContain(" AS hidden")
    expect((await formed(resolvedOf([item]))).text).not.toContain(" JOIN ")
  })
})

describe("names", () => {
  /** Каталог, де реквізит цілі зветься інакше, а вимір — як реквізит. */
  const renamed = (edit: (of: RuntimeCatalog) => void) => {
    const of = structuredClone(catalog)
    edit(of)
    return of
  }

  // Мутація: ключ групи — ім'я реквізиту.
  it("an attribute named as a dimension is another group", async () => {
    const of = renamed((c) => {
      for (const register of c.registers!)
        for (const table of register.virtualTables)
          for (const column of table.columns)
            if (column.name === "placeSku") {
              column.name = "parent"
              column.column = "parent_id"
            }
      const own = report(c).fields.find(({ name }) => name === "company")!
      Object.assign(own.from[0]!, { attribute: "parent", column: "parent_id" })
      for (const { virtualTables } of c.registers!)
        for (const table of virtualTables)
          if ("key" in table)
            table.key = table.key.map((k) =>
              k === "place_sku" ? "parent_id" : k
            )
    })
    const { result } = await formed(
      resolvedOf([field("company"), PARENT], { of }),
      [
        {
          key: JSON.stringify({ parent_id: "sku", [PARENT]: uuid(5) }),
          hidden: JSON.stringify({ [PARENT]: false }),
          ...{ n: "1", level: "0", sum: sum("1") },
        },
        {
          key: JSON.stringify({ parent_id: "sku", [PARENT]: null }),
          hidden: JSON.stringify({ [PARENT]: null }),
          ...{ n: "1", level: "1", sum: sum("1") },
        },
        total({ parent_id: null, [PARENT]: null }, "3"),
      ],
      of
    )
    expect(result.parts[0]!.rows.at(-1)!.key).toEqual([
      { type: "value", value: "sku" },
      {
        type: "hiddenRef",
        ref: { kind: "Catalog", name: "Item" },
        id: uuid(5),
      },
    ])
  })

  // Мутація: лист звіряють за іменем реквізиту — чужий `org` став би скоупом, і
  // звіт відмовив би чи звузився.
  it("an attribute named as the scope kind is no scope", async () => {
    const of = renamed((c) => {
      const item = c.objects.find(({ name }) => name === "Item")!
      const attribute = item.attributes.find(({ name }) => name === "itemOrg")!
      Object.assign(attribute, { name: "org", column: "org_id" })
      const path = report(c).fields.find(({ id }) => id === PATH_FIELD)!
      Object.assign(path.from[0]!.through![0]!, {
        attribute: attribute.id,
        column: "org_id",
      })
    })
    const where: Filter = { attribute: SKU, op: "eq", value: uuid(99) }
    const judged = await judgeReport(resolvedOf([SKU], { of, where }), () =>
      Promise.resolve([
        { now: NOW, rights: JSON.stringify({ use: [ORG], read: [ORG] }) },
      ])
    )
    expect(judged).toEqual({ now: NOW, scopes: [ORG] })
  })
})

const sum = (value: string) =>
  JSON.stringify({
    [report().measures.find((m) => m.name === "opening")!.id]: value,
  })
const total = (key: object, level = "1") => ({
  key: JSON.stringify(key),
  hidden: JSON.stringify({}),
  ...{ n: "1", level, sum: sum("0") },
})

describe("the value of a hidden row", () => {
  const row = (id: string, value: unknown, isHidden = false) => ({
    key: JSON.stringify({ [id]: value }),
    hidden: JSON.stringify({ [id]: isHidden }),
    ...{ n: "1", level: "0", sum: sum("1") },
  })
  const values = async (
    id: string,
    rows: object[],
    direction?: "asc" | "desc"
  ) => {
    const { result } = await formed(
      resolvedOf(
        [id],
        direction === undefined ? {} : { order: [{ by: id, direction }] }
      ),
      [total({ [id]: null }), ...(rows as Record<string, unknown>[])]
    )
    return result.parts[0]!.rows.slice(1).map(({ key: [part] }) =>
      part!.type === "value" ? part!.value : part!.type
    )
  }

  // Мутації: знак виду в `pathOf` однаковий із `empty` чи з числом; кроку
  // порядку немає. Числа 0 і 1 — ті, якими вид можна було б переплутати.
  it("is a group apart from an empty one and from any number, after the seen ones", async () => {
    const rows = [
      row(RATING, null, true),
      row(RATING, "1.00"),
      row(RATING, null),
      row(RATING, "0.00"),
    ]
    expect(await values(RATING, rows)).toEqual([
      "0.00",
      "1.00",
      "empty",
      "noAccess",
    ])
    expect(await values(RATING, rows, "desc")).toEqual([
      "empty",
      "1.00",
      "0.00",
      "noAccess",
    ])
  })

  it("of a reference stands after the hidden references", async () => {
    const rows = [
      row(PARENT, null),
      row(PARENT, null, true),
      row(PARENT, uuid(5)),
    ]
    expect(await values(PARENT, rows)).toEqual([
      "hiddenRef",
      "noAccess",
      "empty",
    ])
  })

  it("a flag that is not a flag is an anomaly", async () => {
    await expect(
      values(RATING, [{ ...row(RATING, null), hidden: `{"${RATING}":"yes"}` }])
    ).rejects.toThrow("not a flag")
  })
})
