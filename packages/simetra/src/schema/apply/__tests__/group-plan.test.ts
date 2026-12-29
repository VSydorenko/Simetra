import { describe, expect, it } from "vitest"
import type { EngineObjectRef } from "../../engine"
import type { GroupMove, GroupTable } from "../group-move"
import { groupNames, rightsOutside } from "../group-plan"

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
