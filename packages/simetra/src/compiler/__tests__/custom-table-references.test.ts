import { describe, expect, it } from "vitest"
import type { z } from "zod"
import { customTableSchema, elementNameSchema } from "simetra/model"
import {
  canonicalSnapshot,
  compile,
  type CompileResult,
} from "simetra/compiler"
// Внутрішні шви компілятора: з `simetra/compiler` навмисно не експортуються.
import { readFiles } from "../pipeline"
import { checkIdentity } from "../stages/identity"
import {
  attribute,
  catalog,
  customTable,
  foreignKeyTargets,
  metaFiles,
  project,
  uuid,
} from "./helpers"

const PROJECT = "project.meta.json"
const LOG = "custom-tables/Log/Log.meta.json"
const CURRENCY = "catalogs/Currency/Currency.meta.json"
const STOCK = "custom-tables/Stock/Stock.meta.json"

const LOG_ID = uuid(1)
const COL_ID = uuid(2)
const COL_CODE = uuid(3)
const COL_REF = uuid(4)
const CURRENCY_ID = uuid(5)
const SKU_ID = uuid(6)
const STOCK_ID = uuid(7)

const columns = [
  { id: COL_ID, name: "id", physicalName: "id", type: "UUID", notNull: true },
  {
    id: COL_CODE,
    name: "code",
    physicalName: "code_col",
    type: "String",
    length: 10,
  },
  { id: COL_REF, name: "currency", physicalName: "currency_id", type: "UUID" },
]

/** Таблиця з кожною позицією, що називає колонку за логічним іменем. */
function fullLog({
  skuColumn = "sku",
  ...overrides
}: Record<string, unknown> = {}) {
  return customTable("Log", {
    id: LOG_ID,
    columns,
    primaryKey: { columns: ["id"] },
    uniques: [{ columns: ["code", "id"] }],
    foreignKeys: [
      {
        columns: ["currency"],
        references: {
          object: { kind: "Catalog", name: "Currency" },
          key: "ref",
        },
      },
      {
        columns: ["code"],
        references: {
          object: { kind: "CustomTable", name: "Stock" },
          columns: [skuColumn],
        },
      },
    ],
    indexes: [{ keys: [{ column: "code" }], include: ["currency"] }],
    // Подання: кожне місце логічного імені реквізиту в списку.
    presentation: {
      contributions: [
        {
          slot: "side",
          element: { type: "field", attribute: "code", movable: true },
        },
        {
          slot: "side",
          element: {
            type: "relatedList",
            id: uuid(10),
            object: { kind: "CustomTable", name: "Stock" },
            attribute: "id",
            movable: true,
          },
        },
      ],
      list: {
        columns: ["code"],
        filterFields: ["currency"],
        sort: [{ attribute: "code", direction: "asc" }],
        groupBy: "currency",
        variants: [
          {
            id: uuid(9),
            title: { en: "Variant" },
            columns: ["code"],
            sort: [{ attribute: "currency", direction: "desc" }],
            groupBy: "code",
          },
        ],
      },
    },
    ...overrides,
  })
}

/**
 * Цілі FK: ключ довідника й не-ключова колонка прийнятої таблиці (FK на
 * таблицю виду веде лише на ключ, спека прав §4.7).
 */
function targets(skuName = "sku") {
  return {
    [CURRENCY]: catalog("Currency", { id: CURRENCY_ID }),
    [STOCK]: customTable("Stock", {
      id: STOCK_ID,
      columns: [
        {
          id: uuid(8),
          name: "id",
          physicalName: "id",
          type: "UUID",
          notNull: true,
        },
        {
          id: SKU_ID,
          name: skuName,
          physicalName: "sku",
          type: "String",
          length: 10,
        },
      ],
    }),
  }
}

function files(entries: Record<string, unknown>) {
  return metaFiles({ [PROJECT]: project(), ...entries })
}

function columnRefs(result: CompileResult) {
  return result
    .model!.references.filter(
      (r) =>
        r.role === "customTable.column" ||
        r.role === "customTable.foreignKeyTarget"
    )
    .map((r) => [r.from.pointer, r.role, r.to.kind, r.to.id])
}

describe("custom table column references", () => {
  it("custom table column lists are indexed", async () => {
    const result = await compile(files({ ...targets(), [LOG]: fullLog() }))
    expect(result.diagnostics).toEqual([])
    expect(columnRefs(result)).toEqual([
      ["/foreignKeys/0/columns/0", "customTable.column", "Element", COL_REF],
      ["/foreignKeys/1/columns/0", "customTable.column", "Element", COL_CODE],
      [
        "/foreignKeys/1/references/columns/0",
        "customTable.foreignKeyTarget",
        "Element",
        SKU_ID,
      ],
      ["/indexes/0/include/0", "customTable.column", "Element", COL_REF],
      ["/indexes/0/keys/0/column", "customTable.column", "Element", COL_CODE],
      ["/primaryKey/columns/0", "customTable.column", "Element", COL_ID],
      ["/uniques/0/columns/0", "customTable.column", "Element", COL_CODE],
      ["/uniques/0/columns/1", "customTable.column", "Element", COL_ID],
    ])
    for (const r of result.model!.references) {
      if (r.role.startsWith("customTable.")) {
        expect(r.from).toEqual(
          expect.objectContaining({ file: LOG, objectId: LOG_ID })
        )
      }
    }
  })

  it("foreign key target columns map to physical names", async () => {
    const result = await compile(files({ ...targets(), [LOG]: fullLog() }))
    const table = result.model!.physical.tables.find((t) => t.name === "log")!
    // Знімок упорядковує FK за іменем, тож перший — за `code_col`.
    expect(table.foreignKeys.map((fk) => [fk.columns, fk.references])).toEqual([
      [["code_col"], { schema: "public", table: "stock", columns: ["sku"] }],
      [
        ["currency_id"],
        { schema: "public", table: "currency", columns: ["id"] },
      ],
    ])
    expect(table.primaryKey?.columns).toEqual(["id"])
    expect(table.uniques.map((u) => u.columns)).toEqual([["code_col", "id"]])
    expect(table.indexes.map((i) => [i.keys, i.include])).toEqual([
      [[{ column: "code_col" }], ["currency_id"]],
    ])
  })

  it("unknown column is reported by stage 2", () => {
    const stage1 = readFiles(
      files({
        ...targets(),
        [LOG]: fullLog({
          primaryKey: { columns: ["nope"] },
          indexes: [{ keys: [{ column: "gone" }], include: [] }],
          foreignKeys: [
            {
              columns: ["currency"],
              references: {
                object: { kind: "CustomTable", name: "Stock" },
                columns: ["missing"],
              },
            },
          ],
        }),
      })
    )
    expect(stage1.diagnostics).toEqual([])
    const stage2 = checkIdentity(
      stage1.objects,
      stage1.brokenNames,
      stage1.project,
      stage1.functionsFiles
    )
    expect(
      stage2.diagnostics.map((d) => [d.code, d.file, d.pointer, d.message])
    ).toEqual([
      [
        "customTable.column-unknown",
        LOG,
        "/primaryKey/columns/0",
        'Log has no column "nope"',
      ],
      [
        "customTable.column-unknown",
        LOG,
        "/foreignKeys/0/references/columns/0",
        'Stock has no column "missing"',
      ],
      [
        "customTable.column-unknown",
        LOG,
        "/indexes/0/keys/0/column",
        'Log has no column "gone"',
      ],
    ])
  })

  it("renaming a target column keeps the custom table canonical fragment", async () => {
    const fragment = async (skuName: string) => {
      const log = fullLog({ skuColumn: skuName })
      const result = await compile(files({ ...targets(skuName), [LOG]: log }))
      expect(result.diagnostics).toEqual([])
      const snapshot = canonicalSnapshot(result.model!) as {
        objects: { id: string; data: unknown }[]
      }
      return snapshot.objects.find((o) => o.id === LOG_ID)!.data
    }
    const before = await fragment("sku")
    const after = await fragment("stockCode")
    expect(after).toEqual(before)
    expect(before).toEqual(
      expect.objectContaining({
        primaryKey: { columns: [COL_ID], deferrable: "no" },
        foreignKeys: [
          expect.objectContaining({
            columns: [COL_REF],
            references: {
              object: { kind: "Catalog", id: CURRENCY_ID },
              key: "ref",
            },
          }),
          expect.objectContaining({
            columns: [COL_CODE],
            references: {
              object: { kind: "CustomTable", id: STOCK_ID },
              columns: [SKU_ID],
            },
          }),
        ],
      })
    )
  })

  it("every element-name field of CustomTable yields index entries", async () => {
    /**
     * Шляхи (сегменти, масив — `*`) усіх полів `elementNameSchema` у схемі.
     * `.meta()` клонує схему, але def у клона той самий — за ним і впізнаємо.
     */
    const namePaths = (schema: z.core.$ZodType, path: string[]): string[][] => {
      if (schema._zod.def === elementNameSchema._zod.def) return [path]
      const def = schema._zod.def as unknown as {
        type: string
        shape?: Record<string, z.core.$ZodType>
        innerType?: z.core.$ZodType
        element?: z.core.$ZodType
        options?: z.core.$ZodType[]
        in?: z.core.$ZodType
      }
      switch (def.type) {
        case "object":
          return Object.entries(def.shape ?? {}).flatMap(([key, child]) =>
            namePaths(child, [...path, key])
          )
        case "optional":
        case "default":
        case "nullable":
        case "readonly":
        case "prefault":
          return namePaths(def.innerType!, path)
        case "array":
          return namePaths(def.element!, [...path, "*"])
        case "union":
          return def.options!.flatMap((option) => namePaths(option, path))
        case "pipe":
          return namePaths(def.in!, path)
        default:
          return []
      }
    }
    const all = namePaths(customTableSchema, [])
      // Імена самих колонок — оголошення, а не посилання.
      .filter((path) => path.join("/") !== "columns/*/name")
      .map((path) => `/${path.join("/")}`)
    // Імена дій команди — слова словника виду: прийнята таблиця кастомних дій
    // не має, тож у індекс вони не йдуть. Перелік названий і звіряється з
    // повним; відсутність діагностики й запису в індексі стверджує окремий
    // тест нижче.
    const ACTION_WORDS = [
      "/presentation/commands/*/action",
      "/presentation/commands/*/requires",
    ]
    expect(all.filter((path) => path.includes("/commands/"))).toEqual(
      ACTION_WORDS
    )
    const paths = all.filter((path) => !ACTION_WORDS.includes(path))
    expect(paths.length).toBeGreaterThan(0)

    // Індекс стадії 2 напряму: `scopeColumn` без виду скоупу — помилка
    // стадії 4, а тут важить лише, чи кожне поле потрапило в індекс.
    const stage1 = readFiles(
      files({
        ...targets(),
        [LOG]: fullLog({ scopeColumn: "id" }),
      })
    )
    const stage2 = checkIdentity(
      stage1.objects,
      stage1.brokenNames,
      stage1.project,
      stage1.functionsFiles
    )
    expect([...stage1.diagnostics, ...stage2.diagnostics]).toEqual([])
    const indexed = stage2.references
      .filter((r) => r.from.file === LOG)
      .map((r) => r.from.pointer.replace(/\/\d+(?=\/|$)/g, "/*"))
    for (const path of paths) expect(indexed).toContain(path)
  })
})

describe("custom table in the presentation", () => {
  it("a command of a standard action gives no diagnostic and no index entry", async () => {
    const result = await compile(
      files({
        [LOG]: customTable("Log", {
          id: LOG_ID,
          columns,
          presentation: {
            commands: [
              {
                id: uuid(11),
                action: "update",
                placement: "bar",
                title: { en: "Save" },
              },
              {
                id: uuid(12),
                handler: "notify",
                requires: "read",
                placement: "menu",
                title: { en: "Notify" },
              },
            ],
          },
        }),
      })
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(
      result.model!.references.filter((r) =>
        r.from.pointer.startsWith("/presentation/commands")
      )
    ).toEqual([])
  })

  it("a form table over a section a custom table cannot have is reported", async () => {
    const result = await compile(
      files({
        [LOG]: customTable("Log", {
          id: LOG_ID,
          columns,
          presentation: {
            form: {
              elements: [
                {
                  type: "table",
                  section: "ghost",
                  children: [{ type: "column", attribute: "zzz" }],
                },
              ],
            },
          },
        }),
      })
    )
    expect(
      result.diagnostics.map((d) => [d.code, d.severity, d.file, d.pointer])
    ).toEqual([
      [
        "reference.unresolved",
        "error",
        LOG,
        "/presentation/form/elements/0/section",
      ],
    ])
  })
})

describe("a large presentation list of a custom table", () => {
  it("compiles without exceeding the call stack", async () => {
    // Розмір списку схема не обмежує: перелік посилань не можна розгортати в
    // аргументи виклику (`push(...)`), інакше плаский JSON переповнює стек.
    const size = 200_000
    const result = await compile(
      files({
        [LOG]: customTable("Log", {
          id: LOG_ID,
          columns,
          presentation: {
            list: { columns: Array.from({ length: size }, () => "code") },
          },
        }),
      })
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(
      result.model!.references.filter((r) =>
        r.from.pointer.startsWith("/presentation/list/columns/")
      )
    ).toHaveLength(size)
  }, 120_000)
})

describe("stage 2: custom table column names", () => {
  const columns = [
    {
      id: uuid(740),
      name: "id",
      physicalName: "id",
      type: "UUID",
      notNull: true,
    },
    { id: uuid(741), name: "email", physicalName: "email", type: "Text" },
  ]
  const compileWith = async (entries: Record<string, unknown>) =>
    await compile(files(entries))
  const log = async (overrides: Record<string, unknown>) =>
    await compileWith({
      [LOG]: customTable("Log", { columns, ...overrides }),
    })
  const codes = (result: CompileResult) =>
    result.diagnostics.map((d) => [d.code, d.severity, d.file, d.pointer])

  it("unknown column in primary key, unique, fk and index", async () => {
    const result = await log({
      primaryKey: { columns: ["uuid"] },
      uniques: [{ columns: ["id", "mail"] }],
      foreignKeys: [
        {
          columns: ["owner"],
          references: {
            external: { schema: "better_auth", table: "user", columns: ["id"] },
          },
        },
      ],
      indexes: [
        { keys: [{ column: "id" }, { column: "nope" }], include: ["gone"] },
      ],
    })
    expect(codes(result)).toEqual([
      ["customTable.column-unknown", "error", LOG, "/foreignKeys/0/columns/0"],
      ["customTable.column-unknown", "error", LOG, "/indexes/0/include/0"],
      ["customTable.column-unknown", "error", LOG, "/indexes/0/keys/1/column"],
      ["customTable.column-unknown", "error", LOG, "/primaryKey/columns/0"],
      ["customTable.column-unknown", "error", LOG, "/uniques/0/columns/1"],
    ])
  })

  it("fk target columns of a kind are a form error, not unknown columns", async () => {
    // Ціль-вид називає ключ (спека прав §4.7): колонки на ній стадія 2 не резолвить,
    // тож і ключ, і реквізит, і невідоме ім'я дають одну помилку форми.
    const result = await compileWith({
      "catalogs/Currency/Currency.meta.json": catalog("Currency", {
        attributes: [attribute("isoCode", { physicalName: "iso_code" })],
      }),
      [LOG]: customTable("Log", {
        columns,
        foreignKeys: ["ref", "isoCode", "missing"].map((name) => ({
          columns: ["id"],
          references: {
            object: { kind: "Catalog", name: "Currency" },
            columns: [name],
          },
        })),
      }),
    })
    expect(codes(result)).toEqual(
      [0, 1, 2].map((i) => [
        "customTable.fk-target-not-key",
        "error",
        LOG,
        `/foreignKeys/${i}/references/columns`,
      ])
    )
  })
})

describe("fk target key of a kind (спека прав §4.7)", () => {
  // Ключ цілі резолвиться за походженням колонок таблиці виду, тож фізичний
  // FK однаковий в обох стилях імен і веде на ключ, який ціль справді має.
  it.each([
    ["ref", ["id"], ["id"]],
    ["scopedRef", ["org", "id"], ["org_id", "id"]],
  ] as const)(
    "%s compiles to a FK on the key of the target",
    async (key, local, physical) => {
      const tables = await Promise.all(
        (["camelCase", "snake_case"] as const).map(async (attributeCase) => {
          const result = await compile(
            foreignKeyTargets(
              {
                columns: [...local],
                references: { object: { kind: "Catalog", name: "Note" }, key },
              },
              { naming: { attributeCase } }
            )
          )
          expect(
            result.diagnostics.filter((d) => d.severity === "error")
          ).toEqual([])
          return result.model!.physical.tables
        })
      )
      const [camel, snake] = tables.map((all) => ({
        // Без FK носія скоупу (спека П2 §6): тест про ціль `log_fk`.
        fk: all
          .find((t) => t.name === "log")!
          .foreignKeys.filter((f) => f.name === "log_fk"),
        note: all.find((t) => t.name === "note")!,
      }))
      expect(camel!.fk).toEqual([
        expect.objectContaining({
          columns: physical,
          references: { schema: "public", table: "note", columns: physical },
        }),
      ])
      expect(snake!.fk).toEqual(camel!.fk)
      // Postgres прийме FK лише на унікальний набір колонок цілі.
      const keys = [
        camel!.note.primaryKey!.columns,
        ...camel!.note.uniques.map((u) => u.columns),
      ]
      expect(keys).toContainEqual(physical)
    }
  )
})
