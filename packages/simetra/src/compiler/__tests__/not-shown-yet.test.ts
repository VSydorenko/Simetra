import { describe, expect, it } from "vitest"
import { compile, renderMessage } from "simetra/compiler"
import { attribute, catalog, metaFiles, project, uuid } from "./helpers"

// Попередження про оголошене, якого екран ще не показує (модель інтерфейсу §5.1).

const PARTY = "catalogs/Party/Party.meta.json"
const text = (en: string) => ({ en })
const field = (name: string, rest: object = {}) => ({
  type: "field",
  attribute: name,
  ...rest,
})
const formOf = (elements: object[], rest: object = {}) => ({
  presentation: { form: { ...rest, elements } },
})

async function warningsOf(
  party: Record<string, unknown>,
  extra: Record<string, unknown> = {}
) {
  const result = await compile(
    metaFiles({
      "project.meta.json": project(),
      [PARTY]: catalog("Party", {
        attributes: [
          attribute("note", { type: "String", length: 50 }),
          attribute("active", { type: "Boolean" }),
        ],
        ...party,
      }),
      ...extra,
    })
  )
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  expect(result.ok).toBe(true)
  return result.diagnostics.filter((d) => d.code === "interface.not-shown-yet")
}
const placesOf = async (...args: Parameters<typeof warningsOf>) =>
  (await warningsOf(...args)).map((d) => [d.file, d.pointer, d.params!.issue])

const FIELD = "/presentation/form/elements/0"
const shown = { op: "eq", attribute: "active", value: true }

describe("interface.not-shown-yet", () => {
  it.each<[string, Record<string, unknown>, string, number]>([
    [
      "visibleWhen",
      formOf([field("note", { visibleWhen: shown })]),
      `${FIELD}/visibleWhen`,
      1759,
    ],
    [
      "pinned",
      formOf([field("note", { pinned: true })]),
      `${FIELD}/pinned`,
      481,
    ],
    [
      "movable",
      formOf([field("note", { movable: false })]),
      `${FIELD}/movable`,
      481,
    ],
    [
      "editor",
      formOf([field("note", { editor: { rows: 3 } })]),
      `${FIELD}/editor`,
      490,
    ],
    [
      "customizable",
      formOf([field("note")], { customizable: false }),
      "/presentation/form/customizable",
      481,
    ],
    [
      "collapsible",
      formOf([
        {
          type: "group",
          id: uuid(700),
          collapsible: true,
          children: [field("note")],
        },
      ]),
      `${FIELD}/collapsible`,
      481,
    ],
    [
      "an element of type slot",
      formOf([field("note"), { type: "slot", id: uuid(701), key: "side" }]),
      "/presentation/form/elements/1",
      490,
    ],
    [
      "groupBy",
      { presentation: { list: { groupBy: "active" } } },
      "/presentation/list/groupBy",
      481,
    ],
    [
      "filterFields",
      { presentation: { list: { filterFields: ["active"] } } },
      "/presentation/list/filterFields",
      481,
    ],
    [
      "variants",
      {
        presentation: {
          list: { variants: [{ id: uuid(702), title: text("Active") }] },
        },
      },
      "/presentation/list/variants",
      481,
    ],
  ])("%s", async (_, party, pointer, issue) => {
    expect(await placesOf(party)).toEqual([[PARTY, pointer, issue]])
  })

  it("a contribution, besides the slot it fills", async () => {
    const slot = { type: "slot", id: uuid(706), key: "side" }
    expect(
      await placesOf({
        presentation: {
          form: { elements: [slot] },
          contributions: [{ slot: "side", element: field("note") }],
        },
      })
    ).toEqual([
      [PARTY, "/presentation/contributions", 490],
      [PARTY, FIELD, 490],
    ])
  })

  it("one warning per key of an object, at its first place", async () => {
    const party = formOf([
      {
        type: "group",
        id: uuid(703),
        children: [field("note", { pinned: true })],
      },
      field("active", { pinned: true }),
    ])
    expect(await placesOf(party)).toEqual([
      [PARTY, `${FIELD}/children/0/pinned`, 481],
    ])
  })

  it("a default of the schema and an empty list are no declaration", async () => {
    expect(
      await placesOf({
        presentation: {
          form: { elements: [field("note")] },
          list: { columns: ["note"], filterFields: [] },
          commands: [],
        },
      })
    ).toEqual([])
  })

  it("the names of the project, an interface component, a subsystem", async () => {
    const component = "interface-components/Gauge/Gauge.meta.json"
    const subsystem = "subsystems/Work/Work.meta.json"
    expect(
      await placesOf(
        {},
        {
          "project.meta.json": project({
            interface: { handlers: ["print"], pages: ["home"] },
          }),
          [component]: {
            id: uuid(704),
            kind: "InterfaceComponent",
            name: "Gauge",
          },
          [subsystem]: {
            id: uuid(705),
            kind: "Subsystem",
            name: "Work",
            icon: "wrench",
            items: [
              { type: "object", object: { kind: "Catalog", name: "Party" } },
              { type: "page", page: "home" },
            ],
          },
        }
      )
    ).toEqual([
      [component, "", 490],
      ["project.meta.json", "/interface/handlers", 490],
      ["project.meta.json", "/interface/pages", 490],
      [subsystem, "/icon", 490],
      [subsystem, "/items/1", 490],
    ])
  })

  it("the text says what is declared, that it has no effect, the issue and the fix", async () => {
    const [found] = await warningsOf(
      formOf([field("note", { visibleWhen: shown })])
    )
    expect(found!.severity).toBe("warning")
    const { message, hint } = renderMessage(found!)
    expect(message).toContain('Catalog "Party"')
    expect(message).toContain("presentation.form.elements.visibleWhen")
    expect(message).toContain("no effect")
    expect(hint).toContain("#1759")
    expect(hint).toContain("Remove it")
    expect(hint).toContain("leave it")
  })
})
