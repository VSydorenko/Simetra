import { describe, expect, it } from "vitest"
import {
  rowsBody,
  rowsFunction,
  type Column,
  type Value,
} from "../../src/compiler/rights/functions"
import { withRollback } from "./connection"

/**
 * Функція таблиці прав віддає рівно ті рядки, з яких її згенеровано
 * (`docs/architecture/rights.md` «Функції прав»). Літерал масиву розбирає лише
 * Postgres: помилка в екрануванні міняла б ролі й дії, а не текст SQL.
 */
const ID = "11111111-1111-4111-8111-111111111111"
const COLUMNS: readonly Column[] = [
  ["object", "text"],
  ["dimension_id", "uuid"],
  ["key", "text"],
]

const CASES: [string, Value[][]][] = [
  ["no rows", []],
  ["one row of nulls", [[null, null, null]]],
  [
    "values an array literal reads as syntax",
    [
      ["NULL", ID, "null"],
      [null, null, "after null"],
      ["", ID, " "],
      ["a,b", null, "{a,b}"],
      ['say "x"', ID, '"'],
      ["it's", null, "''"],
      ["back\\slash", ID, "\\"],
      ['\\"', null, "\\\\"],
      ["$$", ID, "$function$"],
      ["рядок\nдва\t", null, "{}"],
    ],
  ],
  [
    "duplicates in the given order",
    [
      ["b", ID, "2"],
      ["a", null, "1"],
      ["b", ID, "2"],
    ],
  ],
]

describe("functions of rights tables", () => {
  it.each(CASES)("return the rows they were generated from: %s", (_, rows) =>
    withRollback(async (client) => {
      const columns = COLUMNS.map(([name, type]) => `${name} ${type}`)
      await client.query(
        rowsFunction(
          "pg_temp.rights_table()",
          `TABLE (${columns.join(", ")})`,
          rowsBody(COLUMNS, rows)
        )
      )
      const { rows: seen } = await client.query({
        text: "SELECT * FROM pg_temp.rights_table()",
        rowMode: "array",
      })
      expect(seen).toEqual(rows)
    })
  )
})
