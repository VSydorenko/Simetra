import { describe, expect, it } from "vitest"
import type { z } from "zod"
import { customTableSchema } from "simetra/model"
import { declaredExpressions } from "../sql/custom-table-sql"
import { customTable, uuid } from "./helpers"

/*
 * Повнота збирача SQL прийнятої таблиці (#725): його споживають і дозвільний
 * перелік виразів стадії 4, і замикання досяжного агентом. Кожне рядкове
 * поле схеми `CustomTable` або повертає збирач, або назване тут як «не SQL»:
 * нове рядкове поле червоне, доки його не класифікують, тож SQL-поле без
 * ребра обходу непомітно не з'явиться.
 */

/** Рядкові поля, що не несуть SQL-виразу: імена, ідентичності, тексти. */
const NOT_SQL = new Set([
  "/$schema",
  "/id",
  "/name",
  "/physicalName",
  "/schema",
  "/scope",
  "/title/uk",
  "/title/en",
  "/description/uk",
  "/description/en",
  "/kindLabel",
  "/comment",
  "/columns/*/id",
  "/columns/*/name",
  "/columns/*/physicalName",
  "/columns/*/title/uk",
  "/columns/*/title/en",
  "/columns/*/collation/schema",
  "/columns/*/collation/name",
  "/columns/*/comment",
  "/columns/*/ref/name",
  "/columns/*/allowedTypes/*/name",
  "/columns/*/enum/name",
  "/primaryKey/name",
  "/primaryKey/columns/*",
  "/uniques/*/name",
  "/uniques/*/columns/*",
  "/checks/*/name",
  "/foreignKeys/*/name",
  "/foreignKeys/*/columns/*",
  "/foreignKeys/*/references/object/name",
  "/foreignKeys/*/references/columns/*",
  "/foreignKeys/*/references/external/schema",
  "/foreignKeys/*/references/external/table",
  "/foreignKeys/*/references/external/columns/*",
  "/indexes/*/name",
  "/indexes/*/method",
  "/indexes/*/keys/*/column",
  "/indexes/*/keys/*/opclass/schema",
  "/indexes/*/keys/*/opclass/name",
  "/indexes/*/keys/*/collation/schema",
  "/indexes/*/keys/*/collation/name",
  "/indexes/*/include/*",
  "/scopeColumn",
  "/search/fields/*",
])

/**
 * Рядкові поля з ребром замикання поза збирачем виразів: тип Raw-колонки
 * може назвати домен моделі, чий `DEFAULT` обчислюється на вставці, — ребро
 * до домену дає `Index.attached` за типами колонок фізичної таблиці.
 */
const EDGE_ELSEWHERE = new Set(["/columns/*/pgType"])

/** Листки без рядка всередині: обхід їх пропускає. */
const NON_STRING_LEAVES = new Set([
  "boolean",
  "number",
  "bigint",
  "enum",
  "literal",
  "null",
  "undefined",
  "date",
])

/**
 * Шляхи (масив — `*`) усіх рядкових полів схеми. Невідомий контейнер
 * (`record`, `lazy`, `tuple`…) — помилка обходу, а не порожньо: інакше SQL-поле
 * в ньому тест повноти не побачив би. Єдиний виняток — корінь `presentation`:
 * оголошення інтерфейсу (форма, список, команди) не містить SQL.
 */
function stringPaths(schema: z.core.$ZodType, path: string[]): string[] {
  const def = schema._zod.def as unknown as {
    type: string
    shape?: Record<string, z.core.$ZodType>
    innerType?: z.core.$ZodType
    element?: z.core.$ZodType
    options?: z.core.$ZodType[]
    in?: z.core.$ZodType
  }
  switch (def.type) {
    case "string":
      return [`/${path.join("/")}`]
    case "object":
      return Object.entries(def.shape ?? {})
        .filter(([key]) => !(path.length === 0 && key === "presentation"))
        .flatMap(([key, child]) => stringPaths(child, [...path, key]))
    case "optional":
    case "default":
    case "nullable":
    case "readonly":
    case "prefault":
      return stringPaths(def.innerType!, path)
    case "array":
      return stringPaths(def.element!, [...path, "*"])
    case "union":
      return def.options!.flatMap((option) => stringPaths(option, path))
    case "pipe":
      return stringPaths(def.in!, path)
    default:
      if (NON_STRING_LEAVES.has(def.type)) return []
      throw new Error(
        `stringPaths: unknown schema type ${def.type} at /${path.join("/")}`
      )
  }
}

/** Таблиця, де заповнено кожне поле з SQL-виразом. */
const table = customTableSchema.parse(
  customTable("Full", {
    id: uuid(9801),
    physicalName: "full",
    columns: [
      {
        id: uuid(9802),
        name: "id",
        physicalName: "id",
        type: "UUID",
        notNull: true,
        default: "pg_catalog.gen_random_uuid()",
      },
      {
        id: uuid(9803),
        name: "total",
        physicalName: "total",
        type: "Integer",
        generated: { expression: "1 + 1" },
      },
    ],
    checks: [{ name: "full_check", expression: "total > 0" }],
    indexes: [
      {
        name: "full_idx",
        keys: [{ expression: "pg_catalog.lower(id::text)" }],
        where: "total > 1",
      },
    ],
  })
)

describe("declaredExpressions: every SQL field of CustomTable (#725)", () => {
  it("returns every string field not classified as plain text", () => {
    const paths = [...new Set(stringPaths(customTableSchema, []))]
    for (const path of [...NOT_SQL, ...EDGE_ELSEWHERE])
      expect(paths).toContain(path)
    const collected = declaredExpressions(table).map((e) =>
      e.pointer.replace(/\/\d+(?=\/|$)/g, "/*")
    )
    expect(collected.sort()).toEqual(
      paths.filter((p) => !NOT_SQL.has(p) && !EDGE_ELSEWHERE.has(p)).sort()
    )
  })
})
