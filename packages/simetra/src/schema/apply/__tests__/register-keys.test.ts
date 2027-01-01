import { describe, expect, it } from "vitest"
import type { RegisterKeyContract } from "simetra/compiler"
import type { CatalogColumn, CatalogModel } from "simetra/model"
import {
  registerCheckSql,
  registerRefusal,
  registerRefusals,
  withRegisterChecks,
  type RegisterTarget,
} from "../register-keys"
import { ApplyDbError, type ApplyDatabase } from "../port"
import type { DbConnection } from "../../engine"
import type { PlanStep } from "../steps"
import { tableKey } from "../table-key"

/**
 * Які рядки регістра план лічить на цілі, а які лише раннер перед обмеженням
 * (`docs/architecture/registers.md` «Періодичність регістра відомостей»). Самі
 * числа й порядок кроків — у DB-тестах designer.
 */

const NEW = { schema: "app", name: "price" }
const OLD = { schema: "app", name: "price_log" }

const on = (column: string) => `${column} = date_trunc('day', ${column}, 'UTC')`
const REGISTER: RegisterKeyContract = {
  registerId: "00000000-0000-4000-8000-000000000001",
  table: NEW,
  subordinate: false,
  key: { constraint: "price_key", columns: ["item", "period"] },
  period: {
    column: "period",
    constraint: "price_period_truncated",
    expression: on("period"),
    on,
    periodicity: "Day",
    timezone: "UTC",
  },
}

const places = (name: string) =>
  ({
    produced: [{ kind: "constraint", schema: "app", table: "price", name }],
  }) as unknown as PlanStep
const STEPS = [places("price_period_truncated"), places("price_key")]

const column = (
  name: string,
  type: string,
  over: Partial<CatalogColumn> = {}
): CatalogColumn => ({ name, type, notNull: false, ...over })
const PERIOD = column("period", "timestamp with time zone")
const ITEM = column("item", "integer")

const model = (name: string, columns: CatalogColumn[]): CatalogModel => ({
  tables: [
    {
      schema: "app",
      name,
      rowLevelSecurity: "off",
      columns,
      uniques: [],
      checks: [],
      foreignKeys: [],
      indexes: [],
    },
  ],
  enumTypes: [],
  units: [],
})

const checks = (over: Partial<RegisterTarget> = {}) =>
  withRegisterChecks(STEPS, [REGISTER], {
    live: model("price", [ITEM, PERIOD]),
    desired: model("price", [ITEM, PERIOD]),
    names: { table: (t) => t, column: (_, c) => c },
    ...over,
  })

/** Сторожі раннера за видом і те, що план порахує сам. */
const split = (over: Partial<RegisterTarget> = {}) => {
  const { steps, countable } = checks(over)
  return {
    guarded: steps.flatMap((s) => s.registers ?? []).map((c) => c.count),
    counted: countable.map((c) => c.count),
  }
}

const BOTH = ["untruncated", "duplicates"]

describe("what the plan counts and what it leaves to the runner", () => {
  it("both constraints on a table that keeps its columns", () => {
    expect(split()).toEqual({ guarded: BOTH, counted: BOTH })
  })

  it("a renamed table and period are counted and named as the database has them", () => {
    const { steps, countable } = checks({
      live: model("price_log", [
        ITEM,
        column("valid_from", "timestamp with time zone"),
      ]),
      names: {
        table: () => OLD,
        column: (_, c) => (c === "period" ? "valid_from" : c),
      },
    })
    const [period, key] = countable
    expect(period).toMatchObject({ table: OLD, expression: on("valid_from") })
    expect(key).toMatchObject({ table: OLD, columns: ["item", "valid_from"] })
    // Сторож судить у нових іменах, а показує старі: `apply` усе відкочує
    expect(steps[0]!.registers![0]).toMatchObject({
      table: NEW,
      expression: on("period"),
      target: {
        table: "app.price_log",
        show: `SELECT * FROM app.price_log WHERE NOT (${on("valid_from")})`,
      },
    })
  })

  it.each<[string, CatalogColumn, string[]]>([
    ["an empty new dimension is the same in every row", ITEM, BOTH],
    [
      "a default may differ from row to row",
      { ...ITEM, default: "gen_random_uuid()" },
      ["untruncated"],
    ],
  ])("%s", (_, item, counted) => {
    expect(
      split({
        live: model("price", [PERIOD]),
        desired: model("price", [item, PERIOD]),
      })
    ).toEqual({ guarded: BOTH, counted })
  })

  it("a period that changes its type waits for the step", () => {
    const live = model("price", [ITEM, column("period", "date")])
    expect(split({ live })).toEqual({ guarded: BOTH, counted: ["duplicates"] })
    const { steps } = checks({ live })
    // Запиту немає: на цілі він показав би значення, яких уже не буде
    expect(steps[0]!.registers![0]!.target).toEqual({ table: "app.price" })
  })

  it("an empty key column that a step fills is not judged by its old values", () => {
    const fill = {
      produced: [],
      backfill: { table: NEW, column: "item" },
    } as unknown as PlanStep
    const table = model("price", [ITEM, PERIOD])
    const { steps, countable } = withRegisterChecks(
      [fill, ...STEPS],
      [REGISTER],
      {
        live: table,
        desired: table,
        names: { table: (t) => t, column: (_, c) => c },
      }
    )
    expect(countable.map((c) => c.count)).toEqual(["untruncated"])
    expect(steps[2]!.registers![0]!.target).toEqual({ table: "app.price" })
  })

  it("a key without fields: all the records share it", () => {
    const { countable } = withRegisterChecks(
      [places("price_pkey")],
      [
        {
          registerId: REGISTER.registerId,
          table: NEW,
          subordinate: false,
          key: { constraint: "price_pkey", columns: [] },
        },
      ],
      {
        live: model("price", [ITEM]),
        desired: model("price", [column("singleton", "boolean")]),
        names: { table: (t) => t, column: (_, c) => c },
      }
    )
    expect(countable.map(registerCheckSql)).toEqual([
      "SELECT pg_catalog.count(*) AS n FROM (SELECT pg_catalog.count(*) OVER () AS same FROM app.price) AS k WHERE k.same > 1",
    ])
  })

  it("a posted register sends to its documents, not to SQL over the records", () => {
    const { countable } = withRegisterChecks(
      STEPS,
      [{ ...REGISTER, subordinate: true }],
      {
        live: model("price", [ITEM, PERIOD]),
        desired: model("price", [ITEM, PERIOD]),
        names: { table: (t) => t, column: (_, c) => c },
      }
    )
    for (const check of countable)
      expect(registerRefusal(check, 2).params).toMatchObject({
        detail: "subordinate",
      })
  })

  it("a table of a group is judged by the row check, and the guards stay", () => {
    expect(split({ judged: new Set([tableKey("app", "price")]) })).toEqual({
      guarded: BOTH,
      counted: [],
    })
    // Інша таблиця групи цього регістра не звільняє
    expect(split({ judged: new Set([tableKey("app", "other")]) })).toEqual({
      guarded: BOTH,
      counted: BOTH,
    })
  })

  it("a table the plan creates has no records", () => {
    const create = {
      produced: [{ kind: "table", schema: "app", name: "price" }],
    } as unknown as PlanStep
    expect(
      withRegisterChecks([create, ...STEPS], [REGISTER], {
        live: model("other", []),
        desired: model("price", [ITEM, PERIOD]),
        names: { table: (t) => t, column: (_, c) => c },
      })
    ).toEqual({ steps: [create, ...STEPS], countable: [] })
  })

  it("a count the database refuses is a refusal with its SQLSTATE, not a zero", async () => {
    const { countable } = checks()
    const tx = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes("AS n FROM"))
          throw new ApplyDbError("row-level security", "42501")
        // Чинні значення налаштувань: стільки рядків, скільки питали
        return (params![0] as string[]).map(() => ({ value: "" }))
      },
    }
    const reader = {
      transaction: (_: unknown, __: unknown, body: (t: unknown) => unknown) =>
        body(tx),
    } as unknown as ApplyDatabase
    const target = {} as DbConnection
    expect(await registerRefusals(reader, target, countable)).toMatchObject([
      {
        code: "plan.register-count-failed",
        params: { table: "app.price", sqlstate: "42501" },
      },
    ])
  })
})
