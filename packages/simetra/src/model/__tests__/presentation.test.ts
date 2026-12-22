import { describe, expect, it } from "vitest"
import { KIND_REGISTRY } from "../kinds/registry"
import { TWO_WAY_ACTIONS } from "../kinds/actions"
import { catalogSchema, documentSchema, presentationSchema } from "../schemas"

const ID = "3f0c2a7e-1b2d-4c3e-9f4a-5b6c7d8e9f01"
const title = { uk: "Підпис" }

const issues = (value: unknown) => {
  const result = presentationSchema.safeParse(value)
  return result.success ? [] : result.error.issues
}
const command = (extra: object) => ({
  placement: "bar",
  title,
  ...extra,
})
const commandIssues = (cmd: unknown) => issues({ commands: [cmd] })
const rulesOf = (found: ReturnType<typeof issues>) =>
  found.map((i) => (i.code === "custom" ? i.params?.rule : i.code))

// Дія з переходом в обидва боки й дія зі сталим напрямком — з реєстру видів,
// а не за іменем.
const doc = documentSchema.parse({ kind: "Document", name: "Doc" })
const documentActions = KIND_REGISTRY.Document.actions(doc)
const twoWay = documentActions.find(
  (a) =>
    a.transition !== undefined &&
    a.transition.from === undefined &&
    a.transition.to === undefined
)!
const oneWay = documentActions.find((a) => a.transition?.from !== undefined)!

describe("presentation", () => {
  it("accepts an empty presentation and a full one", () => {
    expect(issues({})).toEqual([])
    expect(
      issues({
        form: { elements: [{ type: "field", attribute: "name" }] },
        list: {
          columns: ["name", "price"],
          filterFields: ["name"],
          sort: [{ attribute: "name", direction: "asc" }],
          groupBy: "kind",
          views: ["board"],
          variants: [
            {
              id: ID,
              title,
              columns: ["name"],
              sort: [{ attribute: "price", direction: "desc" }],
              view: "board",
            },
          ],
        },
        commands: [
          command({ action: "approve" }),
          command({ handler: "sendMail", requires: "update", writes: true }),
          { standard: twoWay.name, mark: true, placement: "menu" },
          { standard: twoWay.name, mark: false, placement: "menu" },
        ],
        openMode: "page",
        contributions: [
          {
            slot: "sidebar",
            element: { type: "component", component: "Chart" },
          },
        ],
      })
    ).toEqual([])
  })

  it("rejects an unknown key at the top, in the list and in a variant", () => {
    const keys = (value: unknown) =>
      issues(value).flatMap((i) =>
        i.code === "unrecognized_keys" ? [i.path.join(".")] : []
      )
    expect(keys({ bogus: 1 })).toEqual([""])
    expect(keys({ list: { bogus: 1 } })).toEqual(["list"])
    expect(keys({ list: { variants: [{ title, bogus: 1 }] } })).toEqual([
      "list.variants.0",
    ])
  })

  it("accepts only the three open modes", () => {
    for (const mode of ["panel", "window", "page"]) {
      expect(issues({ openMode: mode })).toEqual([])
    }
    expect(issues({ openMode: "popup" })).not.toEqual([])
  })

  it("takes a list sort direction from a closed set", () => {
    expect(
      issues({ list: { sort: [{ attribute: "a", direction: "up" }] } })
    ).not.toEqual([])
  })
})

describe("list variant filter", () => {
  const variant = (filter: unknown) =>
    issues({ list: { variants: [{ title, filter }] } })

  it("takes the visibleWhen contract", () => {
    expect(
      variant({
        and: [
          { attribute: "status", op: "eq", value: "open" },
          { attribute: "kind", op: "in", value: ["a", "b"] },
        ],
      })
    ).toEqual([])
  })

  it("reports an unknown key of a leaf", () => {
    expect(
      variant({ attribute: "a", op: "eq", value: 1, bogus: 1 })
    ).toMatchObject([
      {
        code: "unrecognized_keys",
        keys: ["bogus"],
        path: ["list", "variants", 0, "filter"],
      },
    ])
  })

  it("rejects a value that is not a scalar", () => {
    expect(variant({ attribute: "a", op: "eq", value: { x: 1 } })).not.toEqual(
      []
    )
    expect(variant({ attribute: "a", op: "in", value: [[1]] })).not.toEqual([])
  })
})

describe("interface command target", () => {
  it("needs exactly one of action, handler and standard", () => {
    expect(rulesOf(commandIssues(command({})))).toEqual([
      "interfaceCommand.target",
    ])
    expect(
      rulesOf(commandIssues(command({ action: "a", handler: "b" })))
    ).toEqual(["interfaceCommand.target"])
    expect(
      rulesOf(commandIssues(command({ action: "a", standard: oneWay.name })))
    ).toEqual(["interfaceCommand.target"])
  })

  it("takes requires and writes only with handler", () => {
    expect(
      rulesOf(commandIssues(command({ action: "a", requires: "update" })))
    ).toEqual(["interfaceCommand.target"])
    expect(
      rulesOf(commandIssues(command({ action: "a", writes: true })))
    ).toEqual(["interfaceCommand.target"])
  })

  it("takes mark and removed only with standard", () => {
    expect(
      rulesOf(commandIssues(command({ action: "a", mark: true })))
    ).toEqual(["interfaceCommand.target"])
    expect(
      rulesOf(
        commandIssues(command({ handler: "a", removed: { reason: title } }))
      )
    ).toEqual(["interfaceCommand.target"])
  })

  it("needs placement and title unless the command is standard", () => {
    expect(rulesOf(commandIssues({ action: "a" }))).toEqual([
      "interfaceCommand.target",
      "interfaceCommand.target",
    ])
    expect(commandIssues({ standard: oneWay.name })).toEqual([])
  })

  it("rejects a handler that is not a code name (Б7)", () => {
    for (const handler of ["../x", "a/b", "a.b", "https://x", "Upper"]) {
      expect(commandIssues(command({ handler })), handler).not.toEqual([])
    }
  })

  it("rejects an icon that is not an identifier (Б4)", () => {
    for (const icon of [
      "javascript:alert(1)",
      "https://x/i.svg",
      "<svg onload=x>",
      "data:image/png;base64,AA",
    ]) {
      expect(commandIssues(command({ action: "a", icon })), icon).not.toEqual(
        []
      )
    }
    expect(commandIssues(command({ action: "a", icon: "file-text" }))).toEqual(
      []
    )
  })
})

describe("standard command mark", () => {
  it("accepts two commands of a two-way action with different mark", () => {
    expect(TWO_WAY_ACTIONS.has(twoWay.name)).toBe(true)
    expect(
      issues({
        commands: [
          { standard: twoWay.name, mark: true, placement: "bar", title },
          { standard: twoWay.name, mark: false, placement: "row", title },
        ],
      })
    ).toEqual([])
  })

  it("needs mark on a two-way action", () => {
    const found = commandIssues({ standard: twoWay.name })
    expect(rulesOf(found)).toEqual(["interfaceCommand.mark"])
    expect(found[0]).toMatchObject({
      params: { action: twoWay.name, expected: "required" },
      path: ["commands", 0, "mark"],
    })
  })

  it("rejects mark on an action with one direction", () => {
    const found = commandIssues({ standard: oneWay.name, mark: true })
    expect(rulesOf(found)).toEqual(["interfaceCommand.mark"])
    expect(found[0]).toMatchObject({
      params: { action: oneWay.name, expected: "not-allowed" },
    })
    expect(commandIssues({ standard: oneWay.name })).toEqual([])
  })

  it("removes a standard command with a reason and nothing else", () => {
    expect(
      commandIssues({
        standard: oneWay.name,
        removed: { reason: title },
      })
    ).toEqual([])
    expect(
      rulesOf(
        commandIssues({
          standard: oneWay.name,
          removed: { reason: title },
          placement: "bar",
        })
      )
    ).toEqual(["interfaceCommand.target"])
    expect(commandIssues({ standard: oneWay.name, removed: {} })).not.toEqual(
      []
    )
  })

  it("takes no id: the address of a standard command is derived", () => {
    const found = commandIssues({ standard: oneWay.name, id: ID })
    expect(rulesOf(found)).toEqual(["interfaceCommand.standard-id"])
    expect(found[0]).toMatchObject({ path: ["commands", 0, "id"] })
    expect(commandIssues(command({ action: "a", id: ID }))).toEqual([])
  })

  it("names only an action of the standard vocabulary", () => {
    expect(commandIssues({ standard: "bogus" })).not.toEqual([])
  })
})

describe("no rights of its own on a command (Б5)", () => {
  it("reports roles, allow and grant as unrecognized keys", () => {
    for (const key of ["roles", "allow", "grant"]) {
      const found = commandIssues(command({ action: "a", [key]: ["admin"] }))
      expect(found, key).toMatchObject([
        {
          code: "unrecognized_keys",
          keys: [key],
          path: ["commands", 0],
        },
      ])
    }
  })
})

describe("slot contributions", () => {
  it("takes a leaf element and a code-name slot key", () => {
    expect(
      issues({
        contributions: [
          { slot: "side", element: { type: "text", text: title } },
        ],
      })
    ).toEqual([])
    expect(
      issues({
        contributions: [
          { slot: "a/b", element: { type: "text", text: title } },
        ],
      })
    ).not.toEqual([])
  })

  it("rejects an element with children or a type the form does not know", () => {
    for (const element of [
      { type: "group", children: [] },
      { type: "tab", title, children: [] },
      { type: "html", html: "<b/>" },
    ]) {
      expect(
        issues({ contributions: [{ slot: "side", element }] }),
        element.type
      ).not.toEqual([])
    }
  })

  it("reports an unknown key of the element", () => {
    expect(
      issues({
        contributions: [
          {
            slot: "side",
            element: { type: "text", text: title, bogus: 1 },
          },
        ],
      })
    ).toMatchObject([{ code: "unrecognized_keys", keys: ["bogus"] }])
  })
})

describe("the presentation field of an object", () => {
  it("is kept when declared and absent otherwise", () => {
    const withIt = catalogSchema.parse({
      kind: "Catalog",
      name: "Item",
      presentation: { openMode: "panel" },
    })
    expect(withIt.presentation).toEqual({ openMode: "panel" })
    expect(
      catalogSchema.parse({ kind: "Catalog", name: "Item" }).presentation
    ).toBeUndefined()
  })
})
