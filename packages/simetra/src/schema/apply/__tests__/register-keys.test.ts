import { describe, expect, it } from "vitest"
import type { RegisterKeyContract } from "simetra/compiler"
import type { CatalogColumn, CatalogModel } from "simetra/model"
import { withRegisterChecks, type RegisterTarget } from "../register-keys"
import type { PlanStep } from "../steps"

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
    written: () => false,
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

  it("a value of a data step is not judged before the step", () => {
    const written = (_: unknown, name: string) => name === "period"
    expect(split({ written })).toEqual({ guarded: BOTH, counted: [] })
    const { steps } = checks({ written })
    // Запиту немає: на цілі він показав би значення, яких уже не буде
    expect(steps[0]!.registers![0]!.target).toEqual({ table: "app.price" })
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
    expect(
      split({ live: model("price", [ITEM, column("period", "date")]) })
    ).toEqual({ guarded: BOTH, counted: ["duplicates"] })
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
        written: () => false,
      })
    ).toEqual({ steps: [create, ...STEPS], countable: [] })
  })
})
