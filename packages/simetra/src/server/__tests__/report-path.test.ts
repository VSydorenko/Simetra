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
  takenBy,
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
  const [through] = takenBy(path)[0]!.through!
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
          ...takenBy(path)[0]!,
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
    new Map(),
    (statement) => {
      if (!statement.text.includes("count(*)")) return Promise.resolve([])
      sent.push(statement)
      return Promise.resolve(rows)
    }
  )) as ReportResult
  return { text: sent[0]!.text, result }
}

/** Колонки шляху в операторі короткі: за місцем поля, а не за іменем. */
const COLUMN = { [SKU]: "f0", [PARENT]: "f1", [RATING]: "f2" }

const objectNamed = (name: string) =>
  catalog.objects.find((o) => o.name === name)!
const attributeId = (object: string, name: string) =>
  objectNamed(object).attributes.find((a) => a.name === name)!.id!
/** Шлях від товару іменами реквізитів самого товару. */
const itemPath = (...names: string[]) =>
  [
    takenBy(report().fields.find(({ id }) => id === SKU)!)[0]!.dimension!,
    ...names.map((name) => attributeId("Item", name)),
  ].join("/")

describe("the settings of a request", () => {
  const settingsOf = (part: object) => ({
    variant: report().variants[0]!.id,
    period: { from: null, to: null },
    ...{ parts: [{ rows: [] }], measures: [report().measures[0]!.id], ...part },
  })
  const prepared = (part: object) =>
    prepareReport(catalog, "user", {
      report: report().id,
      settings: settingsOf(part),
    })

  // Мутація: канонічної форми на вході немає — зліпок і ключі називають шлях.
  it("name a declared field by its id in every place, whatever way it came", () => {
    const at = (sku: string, parent: string) =>
      settingsOf({
        parts: [
          {
            rows: [{ field: sku }],
            cols: [{ field: parent }],
            filters: [{ where: { not: isNull(sku) } }],
          },
        ],
        filters: [{ where: { or: [isNull(parent), isNull(sku)] } }],
        order: [{ by: sku, direction: "asc" }],
      })
    const resolved = prepared(at(itemPath("itemSku"), itemPath("parent")))
    if ("error" in resolved) throw new Error(JSON.stringify(resolved.error))
    expect(resolved.settings).toEqual(at(SKU, PARENT))
    expect(resolved.parts[0]!.rows.nodes[0]!.groups[0]!.field).toBe(SKU)
  })

  // Мутація: після канонічної форми схеми немає — одне поле двічі.
  it.each<[string, () => object, string]>([
    [
      "in one branch",
      () => ({
        parts: [
          { rows: [{ field: SKU, rows: [{ field: itemPath("itemSku") }] }] },
        ],
      }),
      "parts.0.rows.0.rows.0.field",
    ],
    [
      "across rows and columns",
      () => ({
        parts: [
          { rows: [{ field: itemPath("parent") }], cols: [{ field: PARENT }] },
        ],
      }),
      "parts.0.cols.0.field",
    ],
    [
      "in the order",
      () => ({
        order: [SKU, itemPath("itemSku")].map((by) => ({
          by,
          direction: "asc",
        })),
      }),
      "order.1.by",
    ],
  ])("refuse one field under two names %s", (_, part, path) => {
    expect(prepared(part())).toMatchObject({
      error: {
        code: "command.invalid",
        path: `settings.${path}`,
        reason: "report-same-field",
      },
    })
  })

  it.each<[string, () => string]>([
    ["an unknown attribute", () => itemPath() + `/${uuid(99)}`],
    ["an unknown dimension", () => `${uuid(99)}/${uuid(98)}`],
    ["a step after a value", () => itemPath("itemSku", "itemSku")],
  ])("refuse a path that leads to no field at its place: %s", (_, of) => {
    const ref = of()
    const refusal = (part: object) => {
      const got = prepared(part)
      return "error" in got ? got.error : undefined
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
      ].map((path) => ({
        ...{ code: "command.invalid", reason: "report-path" },
        ...{ path: `settings.${path}`, pathKind: "structural" },
        object: { kind: "Report", name: report().name },
      }))
    )
  })

  // Значення з рискою — не шлях.
  it("give no reason of a path for another refusal", () => {
    const got = prepared({
      filters: [{ where: { attribute: PARENT, op: "eq", value: "a/b" } }],
    })
    expect(got).toMatchObject({
      error: { path: "settings.filters.0.where.value" },
    })
    expect(got).not.toHaveProperty("error.reason")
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
    expect(text).toContain(`(t."f0", t."f0_hidden")`)
    expect(text).toContain(
      `jsonb_build_object('${SKU}', t."f0_hidden", '${PARENT}', t."f1_hidden")::text AS hidden`
    )
  })

  // Мутації: ознака лише останнього кроку; спільний крок з'єднано двічі.
  it("joins a shared step once and hides a value behind any hidden step", async () => {
    const { text } = await formed(
      resolvedOf([
        itemPath("parent", "parent", "itemSku"),
        itemPath("parent", "itemAmount"),
        PARENT,
      ])
    )
    const item = `"public"."item"`
    expect(text).toContain(
      ` LEFT JOIN ${item} r0 ON r0."id" = t.d0` +
        ` LEFT JOIN ${item} r1 ON r1."id" = r0."parent_id"` +
        ` LEFT JOIN ${item} r2 ON r2."id" = r1."parent_id") t`
    )
    expect(text.match(/ LEFT JOIN /g)).toHaveLength(3)
    const [first, second, third] = [
      `(t.d0 IS NOT NULL AND r0."id" IS NULL)`,
      `(r0."parent_id" IS NOT NULL AND r1."id" IS NULL)`,
      `(r1."parent_id" IS NOT NULL AND r2."id" IS NULL)`,
    ]
    for (const values of [
      `r0."parent_id" AS c0_0, ${first} AS h0`,
      `r2."item_sku" AS c1_0, (${first} OR ${second} OR ${third}) AS h1`,
      `r1."item_amount" AS c2_0, (${first} OR ${second}) AS h2`,
    ])
      expect(text).toContain(values)
  })

  // Мутація: ключ з'єднання — таблиця, а не колонка: друге поле показало б
  // значення першого.
  it("two references to one object are two joins", async () => {
    const { text } = await formed(
      resolvedOf([
        itemPath("parent", "itemSku"),
        itemPath("itemItem", "itemSku"),
      ])
    )
    expect(text).toContain(
      ` LEFT JOIN "public"."item" r1 ON r1."id" = r0."parent_id"` +
        ` LEFT JOIN "public"."item" r2 ON r2."id" = r0."item_item_id") t`
    )
    expect(text).toContain(`r1."item_sku" AS c0_0`)
    expect(text).toContain(`r2."item_sku" AS c1_0`)
  })

  // Мутація: шлях дає ім'я колонці — база ріже його на 63 байтах.
  it("no name in it is longer than the database takes", async () => {
    const long = itemPath("parent", "parent", "parent", "parent", "itemSku")
    const { text } = await formed(
      resolvedOf([long, itemPath("parent", "parent", "itemSku")], {
        where: isNull(long),
      })
    )
    const names = [...text.matchAll(/"([^"]+)"/g)].map(([, name]) => name!)
    expect(names.length).toBeGreaterThan(20)
    expect(names.filter((name) => Buffer.byteLength(name) > 63)).toEqual([])
  })

  it("the name of its column gives way to a column of the register", async () => {
    const of = structuredClone(catalog)
    for (const { virtualTables } of of.registers!)
      for (const table of virtualTables) {
        for (const column of table.columns)
          if (column.name === "placeSku") column.column = "f0_hidden"
        if ("key" in table)
          table.key = table.key.map((k) =>
            k === "place_sku" ? "f0_hidden" : k
          )
      }
    const { text } = await formed(resolvedOf([SKU], { of }), [], of)
    expect(text).toContain(`(t."_f0", t."_f0_hidden")`)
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
      Object.assign(takenBy(own)[0]!, {
        attribute: "parent",
        column: "parent_id",
      })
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
          key: JSON.stringify({ parent_id: "sku", [COLUMN[PARENT]!]: uuid(5) }),
          hidden: JSON.stringify({ [PARENT]: false }),
          ...{ n: "1", level: "0", sum: sum("1") },
        },
        {
          key: JSON.stringify({ parent_id: "sku", [COLUMN[PARENT]!]: null }),
          hidden: JSON.stringify({ [PARENT]: null }),
          ...{ n: "1", level: "1", sum: sum("1") },
        },
        total({ parent_id: null, [COLUMN[PARENT]!]: null }, "3"),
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
      Object.assign(takenBy(path)[0]!.through![0]!, {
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
    key: JSON.stringify({ [COLUMN[id]!]: value }),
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
      [total({ [COLUMN[id]!]: null }), ...(rows as Record<string, unknown>[])]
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
