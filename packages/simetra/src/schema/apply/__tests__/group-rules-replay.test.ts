import { loadSqlParser } from "simetra/compiler"
import {
  ApplyDbError,
  replayGroupRules,
  type ApplyDatabase,
  type GroupRule,
} from "simetra/schema"
import { expect, it } from "vitest"
import { uuid } from "../../../compiler/__tests__/helpers"

/**
 * Відповідь бази на визначення старого правила: «не стає» — лише про саме
 * визначення. Форми, які друкує Postgres, доводить DB-тест правил групи.
 */
const replay = async (sqlstate: string) => {
  const scratch: ApplyDatabase = {
    statement: () => Promise.reject(new Error("not used")),
    transaction: (_db, _end, fn) =>
      fn({
        extract: () => Promise.reject(new Error("not used")),
        query: <R extends Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[]
        ) => {
          if (sql.includes("ADD CONSTRAINT"))
            return Promise.reject(new ApplyDbError("refused", sqlstate))
          // `withLocalSettings` чекає значення на кожне налаштування
          const rows = sql.includes("current_setting")
            ? (params![0] as string[]).map(() => ({ value: "" }))
            : []
          return Promise.resolve(rows as unknown as R[])
        },
      }),
  }
  const rule = {
    kind: "constraint",
    schema: "app",
    table: "items",
    name: "k",
    facts: { type: "c", definition: "CHECK ((id IS NOT NULL))" },
  }
  return replayGroupRules(
    scratch,
    { url: "unused" },
    {
      move: {
        tables: [
          {
            id: uuid(1),
            schema: "app",
            from: "items",
            to: "item",
            primaryKey: { from: "items_pkey", to: "item_pkey" },
            key: ["id"],
            kept: [{ from: "id", to: "id" }],
            deferred: [],
            computed: [],
            joins: [],
          },
        ],
      },
      rules: [rule as unknown as GroupRule],
      columns: new Map([['["app","items","id"]', {}]]),
      takers: new Map([['["app","items","id"]', { bare: ["id"], only: [] }]]),
      desired: {
        tables: [
          {
            schema: "app",
            name: "item",
            columns: [{ name: "id", type: "uuid" }],
          },
        ],
      } as never,
      parse: await loadSqlParser(),
    }
  )
}

it("records a definition that does not stand and lets a failure of the run through", async () => {
  expect((await replay("42883"))[0]!.variants).toEqual([
    { status: "failed", sqlstate: "42883" },
  ])
  for (const sqlstate of ["55P03", "53200", "57014"])
    await expect(replay(sqlstate)).rejects.toMatchObject({ sqlstate })
})
