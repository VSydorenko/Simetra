import { describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import {
  KIND_REGISTRY,
  interfaceComponentSchema,
  subsystemSchema,
} from "simetra/model"
import { localize } from "../messages"
import { metaFiles, project } from "./helpers"

// Види без сховища інтерфейсу й частина `interface` проєкту в стадії 1
// (спека UI-1 §5.1, Р-UI1-2, Р-UI1-10, Р-UI1-12, Р-UI1-13).

const ID = "3f2b8a52-6d1e-4c0a-9b7e-5a1c2d3e4f50"
const COMPONENT = "interface-components/Panel/Panel.meta.json"
const SUBSYSTEM = "subsystems/Sales/Sales.meta.json"

async function errors(entries: Record<string, unknown>) {
  const result = await compile(
    metaFiles({ "project.meta.json": project(), ...entries })
  )
  return result.diagnostics.filter((d) => d.severity === "error")
}

const component = (extra: Record<string, unknown> = {}) => ({
  id: ID,
  kind: "InterfaceComponent",
  name: "Panel",
  ...extra,
})

describe("storageless interface kinds", () => {
  it("have no table, physical name, scope or schema", () => {
    for (const kind of ["InterfaceComponent", "Subsystem"] as const) {
      const def = KIND_REGISTRY[kind]
      expect(def.physicalName).toBe(false)
      expect(def.materializes).toBe("none")
      expect(def.scope).toBe("absent")
      expect(def.declared).toBe(false)
      expect(def.referenceable).toBe(false)
    }
    expect(KIND_REGISTRY.InterfaceComponent.dir).toBe("interface-components")
    expect(KIND_REGISTRY.Subsystem.dir).toBe("subsystems")
  })
})

describe("InterfaceComponent in stage 1", () => {
  // Посилання видів інтерфейсу в індекс вводить наступна задача блоку, тож
  // повний прогін `compile` з ними ще не збирається: схему розбираємо напряму.
  it("accepts parameters and a read query", () => {
    const parsed = interfaceComponentSchema.safeParse(
      component({
        offerToUser: true,
        parameters: {
          limit: { type: "Integer", required: true, defaultValue: 10 },
          owner: { type: "Ref", ref: { kind: "Catalog", name: "Party" } },
        },
        readQueries: [
          {
            object: { kind: "Catalog", name: "Party" },
            keyAttribute: "owner",
          },
        ],
      })
    )
    expect(parsed.success).toBe(true)
  })

  it("a parameter type has no array, allowedTypes or crossScope", async () => {
    for (const key of ["array", "allowedTypes", "crossScope"]) {
      const found = await errors({
        [COMPONENT]: component({
          parameters: { tags: { type: "String", length: 8, [key]: true } },
        }),
      })
      expect(
        found.map((d) => `${d.code} ${d.pointer}`),
        key
      ).toEqual([`file.unknown-key /parameters/tags/${key}`])
    }
  })

  it("a parameter default is checked by the type like an attribute default", async () => {
    const found = await errors({
      [COMPONENT]: component({
        parameters: { limit: { type: "Integer", defaultValue: "ten" } },
      }),
    })
    expect(found.map((d) => `${d.code} ${d.pointer}`)).toEqual([
      "type.default-mismatch /parameters/limit/defaultValue",
    ])
  })

  it("a parameter default is a JSON scalar, not a fill expression (Б2)", async () => {
    const found = await errors({
      [COMPONENT]: component({
        parameters: {
          day: { type: "Date", defaultValue: { fill: "today" } },
          blob: { type: "Json", defaultValue: { empty: "object" } },
          none: { type: "Integer", defaultValue: null },
        },
      }),
    })
    expect(found.map((d) => d.pointer).sort()).toEqual([
      "/parameters/blob/defaultValue",
      "/parameters/day/defaultValue",
    ])
  })

  it("a parameter String needs length, a Ref needs a target", async () => {
    const found = await errors({
      [COMPONENT]: component({
        parameters: { name: { type: "String" }, owner: { type: "Ref" } },
      }),
    })
    expect(found.map((d) => d.code)).toEqual([
      "type.length-required",
      "type.ref-target-required",
    ])
  })

  it("a read query takes exactly an object and a key attribute", async () => {
    const found = await errors({
      [COMPONENT]: component({
        readQueries: [{ object: { kind: "Catalog", name: "Party" } }],
      }),
    })
    expect(found.map((d) => d.code)).toEqual(["file.schema"])
    const extra = await errors({
      [COMPONENT]: component({
        readQueries: [
          {
            object: { kind: "Catalog", name: "Party" },
            keyAttribute: "owner",
            filter: {},
          },
        ],
      }),
    })
    expect(extra.map((d) => `${d.code} ${d.pointer}`)).toEqual([
      "file.unknown-key /readQueries/0/filter",
    ])
  })

  it("has no physicalName, schema or scope", async () => {
    for (const key of ["physicalName", "schema", "scope"]) {
      const found = await errors({
        [COMPONENT]: component({ [key]: "x" }),
      })
      expect(
        found.map((d) => `${d.code} ${d.pointer}`),
        key
      ).toEqual([`file.unknown-key /${key}`])
    }
  })
})

describe("Subsystem in stage 1", () => {
  // Читача в опису цих видів немає: ні розділ каталогу, ні кодоген його не
  // беруть.
  it.each([
    [COMPONENT, component({ description: { en: "Panel" } })],
    [
      SUBSYSTEM,
      {
        id: ID,
        kind: "Subsystem",
        name: "Sales",
        description: { en: "Sales" },
      },
    ],
  ])("%s takes no description", async (file, data) => {
    const found = await errors({ [file]: data })
    expect(found.map((d) => `${d.code} ${d.pointer}`)).toEqual([
      "file.unknown-key /description",
    ])
  })

  it("accepts every item type", () => {
    const parsed = subsystemSchema.safeParse({
      id: ID,
      kind: "Subsystem",
      name: "Sales",
      icon: "shopping-cart",
      items: [
        { type: "object", object: { kind: "Catalog", name: "Party" } },
        {
          type: "command",
          object: { kind: "Catalog", name: "Party" },
          command: "7d1c5f3a-0b2e-4a6d-8c91-2e4f6a8b0c1d",
        },
        { type: "page", page: "dashboard" },
        {
          type: "subsystem",
          subsystem: { kind: "Subsystem", name: "Reports" },
        },
      ],
    })
    expect(parsed.success).toBe(true)
  })

  it("rejects an icon that is not a kebab identifier and an unknown item", async () => {
    const found = await errors({
      [SUBSYSTEM]: {
        id: ID,
        kind: "Subsystem",
        name: "Sales",
        icon: "https://x/y.svg",
        items: [{ type: "menu" }],
      },
    })
    expect(found.map((d) => `${d.code} ${d.pointer}`)).toEqual([
      "file.schema /icon",
      "file.schema /items/0/type",
    ])
  })

  it("a page name is a code name", async () => {
    const found = await errors({
      [SUBSYSTEM]: {
        id: ID,
        kind: "Subsystem",
        name: "Sales",
        items: [{ type: "page", page: "/dashboard" }],
      },
    })
    expect(found.map((d) => `${d.code} ${d.pointer}`)).toEqual([
      "file.schema /items/0/page",
    ])
  })
})

describe("project interface part", () => {
  const codes = async (declared: unknown) => {
    const result = await compile(
      metaFiles({ "project.meta.json": project({ interface: declared }) })
    )
    return result.diagnostics.filter((d) => d.severity === "error")
  }

  it("accepts handlers, list views and pages", async () => {
    expect(
      await codes({
        handlers: ["openCard"],
        listViews: ["board"],
        pages: ["dashboard"],
      })
    ).toEqual([])
    expect(await codes({})).toEqual([])
  })

  it("a repeated name is interface.name-duplicate in the agent form", async () => {
    const found = await codes({ handlers: ["openCard", "openCard"] })
    expect(found.map((d) => `${d.code} ${d.pointer}`)).toEqual([
      "interface.name-duplicate /interface/handlers/1",
    ])
    const text = localize(found[0]!, "en")
    expect(text.message).toContain('"openCard"')
    expect(text.hint).toContain("remove the repeated entry")
  })

  it("the same name in two different arrays is not a duplicate", async () => {
    expect(await codes({ handlers: ["board"], listViews: ["board"] })).toEqual(
      []
    )
  })

  it("a declared table view is the same rule with the fix to remove it", async () => {
    const found = await codes({ listViews: ["table", "board"] })
    expect(found.map((d) => `${d.code} ${d.pointer}`)).toEqual([
      "interface.name-duplicate /interface/listViews/0",
    ])
    const text = localize(found[0]!, "en")
    expect(text.message).toContain("built in")
    expect(text.hint).toContain('Remove "table"')
  })

  it("a table handler is a normal name", async () => {
    expect(await codes({ handlers: ["table"] })).toEqual([])
  })

  it("a name outside the code name form is refused", async () => {
    const found = await codes({ pages: ["Dash board", "/x"] })
    expect(found.map((d) => `${d.code} ${d.pointer}`)).toEqual([
      "file.schema /interface/pages/0",
      "file.schema /interface/pages/1",
    ])
  })

  it("an unknown key is file.unknown-key", async () => {
    const found = await codes({ widgets: [] })
    expect(found.map((d) => `${d.code} ${d.pointer}`)).toEqual([
      "file.unknown-key /interface/widgets",
    ])
  })
})
