import { describe, expect, it } from "vitest"
import { catalogSchema } from "simetra/model"
import { ownerGraphOf } from "../stages/owner-closure"
import type { ParsedObject } from "../stages/files"
import { catalog } from "./helpers"

/** Розібраний довідник: id — логічне ім'я, `data` — вихід Zod-схеми виду. */
function parsed(
  name: string,
  physicalName: string,
  owners: string[] = [],
  overrides: Record<string, unknown> = {}
): ParsedObject {
  return {
    kind: "Catalog",
    name,
    id: name,
    file: `catalogs/${name}/${name}.meta.json`,
    data: catalogSchema.parse(
      catalog(name, {
        physicalName,
        owners: owners.map((owner) => ({ kind: "Catalog", name: owner })),
        ...overrides,
      })
    ),
  }
}

const names = (objects: readonly ParsedObject[]) => objects.map((o) => o.name)

describe("owner closure", () => {
  // A → B, A → X, B → D, B → E, X → D (власник → підлеглий). Імена таблиць
  // навмисно йдуть проти логічних: E раніше за D, X раніше за B.
  const graph = ownerGraphOf(
    [
      parsed("A", "t_a"),
      parsed("B", "t_z", ["A"]),
      parsed("D", "t_e", ["B", "X"]),
      parsed("E", "t_d", ["B"]),
      parsed("X", "t_b", ["A"]),
    ],
    "public"
  )

  it.each([
    ["A", ["A", "X", "B", "E", "D"]],
    ["B", ["B", "E", "D"]],
    ["X", ["X", "D"]],
    ["D", ["D"]],
  ])("closure of %s follows the one project order", (root, expected) => {
    expect(names(graph.closureOf(root))).toEqual(expected)
  })

  it("an owner comes first even when its table name sorts last", () => {
    const chain = ownerGraphOf(
      [
        parsed("A", "t_c"),
        parsed("B", "t_b", ["A"]),
        parsed("C", "t_a", ["B", "A"]),
      ],
      "public"
    )
    expect(names(chain.closureOf("A"))).toEqual(["A", "B", "C"])
  })

  it("equal table names are ordered by schema", () => {
    const twins = ownerGraphOf(
      [
        parsed("Owner", "owner"),
        parsed("A", "item", ["Owner"], { schema: "zeta" }),
        parsed("B", "item", ["Owner"], { schema: "alpha" }),
      ],
      "public"
    )
    expect(names(twins.closureOf("Owner"))).toEqual(["Owner", "B", "A"])
  })

  it("subordinates come from a hierarchy or from being named an owner", () => {
    const one = ownerGraphOf(
      [
        parsed("Owner", "owner"),
        parsed("Owned", "owned", ["Owner"]),
        parsed("Tree", "tree", [], { hierarchyType: "ItemsOnly" }),
      ],
      "public"
    )
    expect(
      ["Owner", "Owned", "Tree"].map((name) => one.hasSubordinates(name))
    ).toEqual([true, false, true])
  })
})
