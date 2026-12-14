import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { DATABASE_PROVIDERS } from "simetra/model"
import { metaFiles, project } from "./helpers"

/**
 * Службові таблиці нумерації (`docs/architecture/numbering.md` «Лічильник і
 * реєстр номерів»): у знімку кожного проєкту, навіть без жодного об'єкта з
 * нумерацією, бо лічильник мусить пережити зникнення останнього такого об'єкта.
 */

describe("numbering platform tables", () => {
  it.each(DATABASE_PROVIDERS)(
    "%s: the counter and the registry are in an empty project with the spec shape",
    async (provider) => {
      const result = await compile(
        metaFiles({
          "project.meta.json": project({ database: { provider } }),
        })
      )
      expect(result.diagnostics).toEqual([])
      const tables = result.model!.physical.tables.filter(
        (t) => "part" in t.origin && t.origin.part === "numbering"
      )
      const [counters, numbers] = [
        tables.find((t) => t.name === "number_counters")!,
        tables.find((t) => t.name === "numbers")!,
      ]
      expect(tables).toHaveLength(2)
      // Платформні таблиці без об'єкта-власника
      expect([counters.origin, numbers.origin]).toEqual([
        { part: "numbering" },
        { part: "numbering" },
      ])
      // Типове значення — у формі каталогу (`''::text`): двигун читає її з бази
      // й порівнює з еталоном установки, а `''` дало б хибну відмінність
      expect(counters.columns.find((c) => c.name === "prefix")?.default).toBe(
        "''::text"
      )
      expect(counters.columns.map((c) => [c.name, c.type, c.notNull])).toEqual([
        ["numerator", "uuid", true],
        ["scope", "uuid", false],
        ["period", "date", false],
        ["prefix", "text", true],
        ["last_value", "bigint", true],
      ])
      // Арбітр `ON CONFLICT` тригерів: `NULL` скоупу й періоду рівні
      expect(counters.uniques).toEqual([
        {
          name: "number_counters_key",
          columns: ["numerator", "scope", "period", "prefix"],
          nullsNotDistinct: true,
        },
      ])
      expect(numbers.columns.map((c) => [c.name, c.type, c.notNull])).toEqual([
        ["object", "uuid", true],
        ["row_id", "uuid", true],
        ["numerator", "uuid", true],
        ["scope", "uuid", false],
        ["period", "date", false],
        ["number", "text", true],
        ["uniq", "boolean", true],
      ])
      // `object` у ключі: той самий UUID рядка у двох таблицях — два записи
      expect(numbers.primaryKey?.columns).toEqual(["object", "row_id"])
      expect(numbers.indexes).toEqual([
        {
          name: "numbers_unique",
          unique: true,
          method: "btree",
          keys: [
            { column: "numerator" },
            { column: "scope" },
            { column: "period" },
            { column: "number" },
          ],
          include: [],
          where: "uniq",
          nullsNotDistinct: true,
        },
      ])
      expect(numbers.rowLevelSecurity).toBe("enabled")
    }
  )
})
