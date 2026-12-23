import { describe, expect, it } from "vitest"
import { addElement, compile } from "simetra/compiler"
import { catalog, customTable, metaFiles, project, uuid } from "./helpers"

/*
 * Форма тексту, який рендер вставляє в DDL дослівно
 * (`docs/architecture/application-sql.md` «Вирази й типи прийнятої таблиці»):
 * кожна з п'яти позицій виразу — рівно один вираз, `pgType` — рівно одна назва
 * типу. Тексти доводять форму, тож вони нешкідливі.
 */

const LOG = "custom-tables/Log/Log.meta.json"
const CODE = "customTable.sql-form"

const amount = {
  id: uuid(1205002),
  name: "amount",
  physicalName: "amount",
  type: "Integer",
}
const columns = [
  {
    id: uuid(1205001),
    name: "id",
    physicalName: "id",
    type: "UUID",
    notNull: true,
  },
  amount,
]
const added = {
  id: uuid(1205003),
  name: "extra",
  physicalName: "extra",
  type: "Text",
}

const POSITIONS = {
  default: {
    pointer: "/columns/2/default",
    table: (text: string) => ({
      columns: [...columns, { ...added, default: text }],
    }),
  },
  generated: {
    pointer: "/columns/2/generated/expression",
    table: (text: string) => ({
      columns: [...columns, { ...added, generated: { expression: text } }],
    }),
  },
  check: {
    pointer: "/checks/0/expression",
    table: (text: string) => ({
      columns,
      checks: [{ name: "log_check", expression: text }],
    }),
  },
  "index key": {
    pointer: "/indexes/0/keys/0/expression",
    table: (text: string) => ({
      columns,
      indexes: [{ name: "log_idx", keys: [{ expression: text }] }],
    }),
  },
  "index where": {
    pointer: "/indexes/0/where",
    table: (text: string) => ({
      columns,
      indexes: [{ name: "log_idx", keys: [{ column: "id" }], where: text }],
    }),
  },
  pgType: {
    pointer: "/columns/2/pgType",
    table: (text: string) => ({
      columns: [...columns, { ...added, type: "Raw", pgType: text }],
    }),
  },
} as const

type Position = keyof typeof POSITIONS

const EXPRESSIONS = (Object.keys(POSITIONS) as Position[]).filter(
  (p) => p !== "pgType"
)

const files = (position: Position, text: string, schema?: string) =>
  metaFiles({
    "project.meta.json": project(),
    [LOG]: customTable("Log", {
      ...(schema === undefined ? {} : { schema }),
      ...POSITIONS[position].table(text),
    }),
  })

const found = (result: {
  diagnostics: readonly {
    code: string
    severity: string
    file: string
    pointer: string
    params?: Record<string, unknown>
  }[]
}) =>
  result.diagnostics.map(({ code, severity, file, pointer, params }) => ({
    code,
    severity,
    file,
    pointer,
    params,
  }))

const refusal = (position: Position, expected = "expression") => ({
  code: CODE,
  severity: "error",
  file: LOG,
  pointer: POSITIONS[position].pointer,
  params: { schema: "public", name: "log", expected },
})

describe("an expression of an adopted table", () => {
  const REFUSED = [
    ["two elements", "1, 2"],
    ["parentheses closed from inside", "(amount) + 1) + (1"],
    ["parentheses hidden by a comment", "amount) -- note"],
    ["an alias", "amount AS total"],
    ["a bare alias", "amount total"],
    ["a line comment without a line end", "amount -- note"],
    ["an open block comment", "amount /* note"],
    ["a source", "amount FROM other"],
    ["a modifier of the query", "DISTINCT amount"],
    ["a union", "(SELECT 1) UNION (SELECT 2)"],
    ["a statement end", "amount;"],
    ["nothing", " "],
  ] as const

  it.each(
    EXPRESSIONS.flatMap((position) =>
      REFUSED.map(([form, text]) => ({ position, form, text }))
    )
  )("$position refuses $form", async ({ position, text }) => {
    const result = await compile(files(position, text))
    expect(result.ok).toBe(false)
    expect(result.model).toBeUndefined()
    expect(found(result)).toEqual([refusal(position)])
  })

  it.each(
    EXPRESSIONS.flatMap((position) =>
      [
        "1",
        "(amount IS NOT NULL)",
        "lower('a'::text)",
        "('a'::text COLLATE \"C\")",
        "CASE\n    WHEN (amount > 0) THEN 1\n    ELSE 2\nEND",
        "'1, 2) -- note'",
        "1 /* note */",
        "1 -- note\n",
      ].map((text) => ({ position, text }))
    )
  )("$position takes $text", async ({ position, text }) => {
    const result = await compile(files(position, text))
    expect(found(result)).toEqual([])
    expect(result.model).toBeDefined()
  })

  // Рендер ставить значення за замовчуванням без дужок, а граматика колонки
  // після `DEFAULT` вужча за вираз: `COLLATE` стає частиною колонки, `IS NULL`
  // не розбирається.
  describe.each(["'a' COLLATE \"C\"", "amount IS NULL", "true AND false"])(
    "%s",
    (text) => {
      it("is refused bare as a column default", async () => {
        expect(found(await compile(files("default", text)))).toEqual([
          refusal("default"),
        ])
      })
      it.each(EXPRESSIONS.filter((p) => p !== "default"))(
        "is one expression in %s",
        async (position) => {
          expect(found(await compile(files(position, text)))).toEqual([])
        }
      )
    }
  )
})

describe("the type of a Raw column", () => {
  it.each([
    ["a constraint", "uuid NOT NULL"],
    ["a default", "uuid DEFAULT 1"],
    ["a collation", 'text COLLATE "C"'],
    ["a second column", "uuid, other uuid"],
    ["parentheses hidden by a comment", "uuid) -- note"],
    ["a line comment without a line end", "uuid -- note"],
    ["an open block comment", "uuid /* note"],
    ["a cast", "uuid::text"],
    ["a set", "SETOF uuid"],
    ["a call in the modifier", "numeric(length('a'))"],
    ["nothing", " "],
  ])("refuses %s", async (_, text) => {
    const result = await compile(files("pgType", text))
    expect(result.ok).toBe(false)
    expect(result.model).toBeUndefined()
    expect(found(result)).toEqual([refusal("pgType", "type")])
  })

  // Тексти `format_type()`: саме їх пише в `pgType` прийом наявної бази.
  it.each([
    "uuid",
    '"char"',
    "tsvector",
    "double precision",
    "numeric(12,2)",
    "numeric(5,-2)",
    "bit varying(8)",
    "character varying(10)[]",
    "timestamp(3) with time zone",
    "time without time zone",
    "interval day to second(3)",
    "interval(2)",
    "int4range",
    "extensions.vector(3)",
    "extensions.halfvec(3)[]",
    "public.geometry(Point,4326)",
    "extensions.geography(PolygonZM,4326)",
    "extensions.citext",
    "public.ltree[]",
    'app."Mixed ""Name"""',
    'app."Mixed-Case"(4)[]',
  ])("takes %s", async (text) => {
    const result = await compile(files("pgType", text))
    expect(found(result)).toEqual([])
    expect(
      result
        .model!.physical.tables.find((t) => t.name === "log")!
        .columns.find((c) => c.name === "extra")!.type
    ).toBe(text)
  })
})

describe("the refusal is of the repair class", () => {
  const broken = () => {
    const input = files("check", "1, 2", "app")
    input.set("catalogs/Item/Item.meta.json", JSON.stringify(catalog("Item")))
    return input
  }
  const element = { name: "note", type: "Text" }
  const options = () => {
    let n = 1205100
    return {
      schemaPath: (file: string, schemaFile: string) =>
        `schemas-of/${file}/${schemaFile}`,
      newId: () => uuid(++n),
    }
  }
  const keys = (result: Parameters<typeof found>[0]) =>
    found(result).map((d) => [d.code, d.params?.schema, d.params?.name])

  it("repair mode gives the model and keeps the error", async () => {
    const result = await compile(broken(), { repair: true })
    expect(result.ok).toBe(false)
    expect(result.model).toBeDefined()
    expect(keys(result)).toEqual([[CODE, "app", "log"]])
  })

  it("a mutation of another object is written", async () => {
    const result = await addElement(
      broken(),
      {
        target: { kind: "Catalog", name: "Item" },
        collection: "attributes",
        element,
      },
      options()
    )
    expect(result.written).toBe(true)
    expect(keys(result)).toEqual([[CODE, "app", "log"]])
  })

  it("a mutation that adds the error is not written", async () => {
    const input = files("check", "1")
    const result = await addElement(
      input,
      {
        target: { kind: "CustomTable", name: "Log" },
        collection: "columns",
        element: { ...element, default: "1, 2" },
      },
      options()
    )
    expect(result.ok).toBe(false)
    expect(result.written).toBeUndefined()
    expect(keys(result)).toContainEqual([CODE, "public", "log"])
  })
})
