import { describe, expect, it } from "vitest"
import type { EngineObjectRef } from "../../engine"
import type { GroupMove, GroupTable } from "../group-move"
import {
  blockingKeys,
  domainArrays,
  groupNames,
  rightsOutside,
  unrealizedMove,
} from "../group-plan"
import type { GroupRule } from "../group-rules-facts"
import { intentStep, type PlanStep } from "../steps"

const deferred = (from: string, to: string) => ({
  from,
  to,
  type: "text",
  use: "unused" as const,
  releases: {},
})
const table = (
  from: string,
  to: string,
  over: Partial<GroupTable> = {}
): GroupTable => ({
  id: to,
  schema: "app",
  from,
  to,
  primaryKey: { from: `${from}_pkey`, to: `${to}_pkey` },
  key: ["id"],
  kept: [{ from: "id", to: "id" }],
  deferred: [],
  computed: [],
  joins: [],
  ...over,
})
/** Обмін таблиць `a` і `b`; у `a` міняються й колонки. */
const MOVE: GroupMove = {
  tables: [
    table("a", "b", {
      kept: [
        { from: "x", to: "y" },
        { from: "y", to: "x" },
      ],
      deferred: [
        deferred("price", "simetra_old_price"),
        deferred("simetra_old_note", "simetra_old_note"),
      ],
      computed: [{ column: "price", type: "numeric", expression: "price" }],
    }),
    table("b", "a"),
  ],
}
const at = (name: string) => ({ schema: "app", name })

describe("groupNames", () => {
  it("is the identity without a group", () => {
    const names = groupNames(undefined)
    const ref: EngineObjectRef = {
      kind: "default",
      schema: "app",
      table: "a",
      name: "x",
    }
    expect(names.table(at("a"))).toEqual(at("a"))
    expect(names.column(at("a"), "x")).toBe("x")
    expect(names.original(ref)).toEqual(ref)
  })

  it("gives the old names through a swap of tables and of columns", () => {
    const names = groupNames(MOVE)
    expect(names.table(at("b"))).toEqual(at("a"))
    expect(names.table(at("a"))).toEqual(at("b"))
    expect(names.table(at("c"))).toEqual(at("c"))
    expect(
      ["x", "y", "simetra_old_price", "simetra_old_note"].map((c) =>
        names.column(at("b"), c)
      )
    ).toEqual(["y", "x", "price", "simetra_old_note"])
    // Новий реквізит `price` — не стара колонка `price`: на цілі його немає
    expect(names.column(at("b"), "price")).toBe("simetra_old_price")
  })

  it("names an engine reference as the applied state does", () => {
    const { original } = groupNames(MOVE)
    const ref = (kind: string, name: string): EngineObjectRef =>
      ({ kind, schema: "app", table: "b", name }) as EngineObjectRef
    expect(original(ref("default", "x"))).toMatchObject({
      table: "a",
      name: "y",
    })
    expect(original(ref("policy", "x"))).toMatchObject({
      table: "a",
      name: "x",
    })
  })
})

it("rightsOutside forgets the tables of the group and their columns only", () => {
  const relation = (ident: string) => ({
    kind: "relation" as const,
    ident,
    schema: "app",
    name: ident,
    relation: null,
  })
  const column = (of: string) => ({
    kind: "column" as const,
    ident: `${of}.x`,
    schema: "app",
    name: "x",
    relation: of,
  })
  const rights = {
    objects: [
      relation("app.a"),
      column("app.a"),
      relation("app.c"),
      column("app.c"),
    ],
    rights: [],
  }
  expect(rightsOutside(rights, undefined)).toBe(rights)
  expect(rightsOutside(rights, MOVE).objects.map((o) => o.ident)).toEqual([
    "app.c",
    "app.c.x",
  ])
})

// Спека промоції §8.1, «Запобіжник»: назви — ті, які бачить двигун
describe("unrealizedMove", () => {
  const column = (table: string, name: string, schema = "app") => ({
    kind: "column",
    schema,
    table,
    name,
  })
  const TABLE = { kind: "table", schema: "app", name: "a" }
  const step = (over: Partial<PlanStep>): PlanStep => ({
    ...intentStep("SELECT 1", []),
    id: "s1",
    origin: "engine",
    ...over,
  })
  it.each<[string, Partial<PlanStep>, string | undefined]>([
    ["drops a table of the group", { destroyed: [TABLE] }, "app.a"],
    [
      "drops a column kept in place",
      { destroyed: [column("b", "y")] },
      "app.b.y",
    ],
    [
      "drops a deferred column",
      { destroyed: [column("b", "simetra_old_price")] },
      "app.b.simetra_old_price",
    ],
    [
      "loses data of a kept column",
      { consumed: [column("b", "y")], dataLoss: true },
      "app.b.y",
    ],
    [
      "changes a kept column",
      { consumed: [column("b", "y")], dataLoss: false },
      undefined,
    ],
    // Старе ім'я `price` тепер має новий реквізит
    ["drops the old name", { destroyed: [column("b", "price")] }, undefined],
    [
      "drops the same name elsewhere",
      { destroyed: [column("b", "y", "crm"), column("c", "y")] },
      undefined,
    ],
    [
      "is not of the engine",
      { destroyed: [TABLE], origin: "group" },
      undefined,
    ],
  ])("a step that %s", (_name, over, objects) => {
    expect(
      unrealizedMove([step(over)], MOVE).map((d) => [d.code, d.params])
    ).toEqual(
      objects === undefined
        ? []
        : [["plan.rename-not-realized", { objects, group: "yes" }]]
    )
  })
})

// Спека промоції §8.1, «Ключ із таблиці поза межею плану»
describe("blockingKeys", () => {
  const tables = [
    ...MOVE.tables,
    table("rates", "rate", { primaryKey: { from: "rates_pkey", to: null } }),
  ]
  const key = (
    from: string,
    toTable: string,
    onPrimaryKey: boolean
  ): GroupRule => {
    const [schema, name] = from.split(".") as [string, string]
    return {
      kind: "foreignKey",
      schema,
      table: name,
      name: "k",
      toSchema: "app",
      toTable,
      onPrimaryKey,
      facts: {
        definition: "",
        pairs: [
          { from: "x", to: "code" },
          { from: "y", to: "No" },
        ],
        match: "s",
        onUpdate: "a",
        onDelete: "c",
        deferrable: false,
        deferred: false,
        validated: true,
      },
    }
  }
  const held = (rule: GroupRule, schemas = ["app"]) =>
    blockingKeys([rule], tables, { schemas }).map((d) => d.params)
  it("refuses a key from outside the plan that the move would have to drop", () => {
    const params = {
      reason: "outsideKey",
      table: "crm.orders",
      key: "k",
      references: "app.a",
      columns: 'code, "No"',
      held: "unique",
      sql: "ALTER TABLE crm.orders DROP CONSTRAINT k;",
    }
    expect(held(key("crm.orders", "a", false))).toEqual([params])
    expect(held(key("crm.orders", "rates", true))).toEqual([
      { ...params, references: "app.rates", held: "primaryKey" },
    ])
  })

  it.each<[string, GroupRule, string[]?]>([
    ["a key on a primary key that stays", key("crm.orders", "a", true)],
    ["a key inside the plan", key("app.logs", "a", false)],
    [
      "a key of a schema the plan holds",
      key("crm.o", "a", false),
      ["app", "crm"],
    ],
    ["a key of the group itself", key("app.b", "a", false)],
  ])("lets %s be", (_name, rule, schemas) => {
    expect(held(rule, schemas)).toEqual([])
  })
})

it("domainArrays refuses only a column that is an array of a domain", () => {
  const key = (column: string) => JSON.stringify(["app", "My Goods", column])
  expect(
    domainArrays(
      new Map([
        [key("id"), {}],
        [key("moods"), { arrayOf: "enum" }],
        [
          key("words"),
          {
            domainArray: { domain: "app.word", base: "character varying(9)[]" },
          },
        ],
      ])
    ).map((d) => [d.code, d.params])
  ).toEqual([
    [
      "plan.promotion-unsupported",
      {
        reason: "domainArray",
        table: 'app."My Goods"',
        column: "words",
        domain: "app.word",
        type: "character varying(9)[]",
        sql: 'ALTER TABLE app."My Goods" ALTER COLUMN words TYPE character varying(9)[];',
      },
    ],
  ])
})
