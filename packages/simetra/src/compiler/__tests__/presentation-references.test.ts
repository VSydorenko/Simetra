import { describe, expect, it } from "vitest"
import {
  applyChanges,
  compile,
  fixFiles,
  renameElement,
  type CompileResult,
  type ElementTarget,
} from "simetra/compiler"
import { KIND_REGISTRY, METADATA_KINDS } from "simetra/model"
import { readReferenceDomain } from "./fixtures/reference-domain"
import {
  attribute,
  catalog,
  customTable,
  document,
  metaFiles,
  project,
  uuid,
} from "./helpers"

// Стадія 2 для подання, підсистеми й компонента (спека UI-1 §5.1–5.2,
// ADR-0174): id вкладених елементів, посилання за іменем і
// на об'єкти, каскад перейменування. Усе на стандартних механізмах: реєстр
// видів, `identity.id-*`, індекс посилань.

type Json = Record<string, unknown>

const PARTY = "catalogs/Party/Party.meta.json"
const ORDER = "catalogs/Order/Order.meta.json"
const PANEL = "interface-components/Panel/Panel.meta.json"
const MENU = "subsystems/Menu/Menu.meta.json"
const SUB = "subsystems/Sub/Sub.meta.json"

const ACCRUAL = "documents/ServiceAccrual/ServiceAccrual.meta.json"
const COUNTERPARTY = "catalogs/Counterparty/Counterparty.meta.json"
const RECORD_SUMMARY =
  "interface-components/RecordSummary/RecordSummary.meta.json"
const SERVICE = "subsystems/Service/Service.meta.json"
const COLOR = "enumerations/Color/Color.meta.json"

/** Перерахування `Color` зі значеннями `Red`, `Blue`. */
const color = () => ({
  id: uuid(760),
  kind: "Enumeration",
  name: "Color",
  physicalName: "color",
  values: [
    { id: uuid(761), name: "Red", physicalName: "red" },
    { id: uuid(762), name: "Blue", physicalName: "blue" },
  ],
})

const json = (files: ReadonlyMap<string, string>, path: string) =>
  JSON.parse(files.get(path)!) as Json

async function errorsOf(entries: Record<string, unknown>) {
  const result = await compile(
    metaFiles({ "project.meta.json": project(), ...entries })
  )
  return brief(result)
}

const brief = (result: CompileResult) =>
  result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => `${d.code} ${d.file} ${d.pointer}`)

const APPROVE = { customActions: [{ id: uuid(790), name: "approve" }] }

const party = (presentation: unknown, extra: Json = {}) =>
  catalog("Party", {
    attributes: [attribute("title"), attribute("notes")],
    tabularSections: [
      {
        id: uuid(501),
        name: "lines",
        physicalName: "lines",
        attributes: [attribute("qty"), attribute("price")],
      },
      {
        id: uuid(502),
        name: "others",
        physicalName: "others",
        attributes: [attribute("qty")],
      },
    ],
    presentation,
    ...extra,
  })

describe("identity of nested presentation elements", () => {
  it("reports a missing id of every identified element and no other", async () => {
    const presentation = {
      form: {
        elements: [
          { type: "field", attribute: "title" },
          { type: "group", children: [{ type: "text", text: { uk: "т" } }] },
          {
            type: "table",
            section: "lines",
            children: [{ type: "column", attribute: "qty" }],
          },
        ],
      },
      list: { variants: [{ title: { uk: "В" } }] },
      commands: [{ action: "approve", placement: "bar", title: { uk: "Дія" } }],
    }
    expect(await errorsOf({ [PARTY]: party(presentation, APPROVE) })).toEqual([
      `identity.id-missing ${PARTY} /presentation/commands/0/id`,
      `identity.id-missing ${PARTY} /presentation/form/elements/1/children/0/id`,
      `identity.id-missing ${PARTY} /presentation/form/elements/1/id`,
      `identity.id-missing ${PARTY} /presentation/list/variants/0/id`,
    ])
  })

  it("reports a repeated id across form elements, commands and the model", async () => {
    const dup = uuid(700)
    const presentation = {
      form: {
        elements: [
          { type: "group", id: dup, children: [] },
          { type: "text", id: dup, text: { uk: "т" } },
        ],
      },
      commands: [
        {
          id: dup,
          action: "approve",
          placement: "bar",
          title: { uk: "Дія" },
        },
      ],
    }
    expect(await errorsOf({ [PARTY]: party(presentation, APPROVE) })).toEqual([
      `identity.id-duplicate ${PARTY} /presentation/commands/0/id`,
      `identity.id-duplicate ${PARTY} /presentation/form/elements/1/id`,
    ])
    // Той самий простір id, що в елементів моделі: id реквізиту займає й елемент форми.
    const taken = party({
      form: { elements: [{ type: "text", id: uuid(501), text: { uk: "т" } }] },
    })
    expect(await errorsOf({ [PARTY]: taken })).toEqual([
      `identity.id-duplicate ${PARTY} /presentation/form/elements/0/id`,
    ])
  })

  it("fix assigns the missing ids and keeps the existing ones", async () => {
    const kept = uuid(701)
    const presentation = {
      form: {
        elements: [
          { type: "group", id: kept, children: [] },
          { type: "slot", key: "side" },
        ],
      },
      list: { variants: [{ title: { uk: "В" } }] },
      commands: [
        { action: "approve", placement: "bar", title: { uk: "Дія" } },
        { standard: "create", placement: "bar" },
      ],
      contributions: [
        { slot: "side", element: { type: "text", text: { uk: "т" } } },
      ],
    }
    const files = metaFiles({
      "project.meta.json": project(),
      [PARTY]: party(presentation, APPROVE),
    })
    let n = 800
    const result = await fixFiles(files, {
      schemaPath: (file, schema) => `s/${file}/${schema}`,
      newId: () => uuid(++n),
    })
    expect(result.ok).toBe(true)
    const fixed = json(applyChanges(files, result.changes), PARTY)
    const after = fixed.presentation as {
      form: { elements: Json[] }
      list: { variants: Json[] }
      commands: Json[]
      contributions: { element: Json }[]
    }
    expect(after.form.elements[0]!.id).toBe(kept)
    expect(after.form.elements[1]!.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(after.list.variants[0]!.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(after.commands[0]!.id).toMatch(/^[0-9a-f-]{36}$/)
    // Запис `standard` власного id не має: `fix` його не призначає.
    expect(after.commands[1]).not.toHaveProperty("id")
    expect(after.contributions[0]!.element.id).toMatch(/^[0-9a-f-]{36}$/)
    // Поле й колонка власного id не мають: їхня адреса — id елемента моделі.
    const clean = await compile(applyChanges(files, result.changes))
    expect(brief(clean)).toEqual([])
  })

  it("every kind with presentation lists its identified elements", () => {
    const withPresentation = METADATA_KINDS.filter(
      (kind) => KIND_REGISTRY[kind].presentation === true
    )
    expect(withPresentation.length).toBeGreaterThan(0)
    for (const kind of withPresentation) {
      expect(KIND_REGISTRY[kind].identifiedElements, kind).toBeDefined()
    }
  })
})

describe("references by name from the presentation", () => {
  const form = (elements: unknown[]) => ({ form: { elements } })

  it("reports a name that does not exist with the existing reference diagnostic", async () => {
    const presentation = {
      form: {
        elements: [
          { type: "field", attribute: "ghost" },
          {
            type: "field",
            attribute: "title",
            visibleWhen: { attribute: "phantom", op: "isNull" },
          },
          {
            type: "table",
            section: "lines",
            children: [
              { type: "column", attribute: "qty" },
              { type: "column", attribute: "ghostColumn" },
            ],
          },
          { type: "table", section: "ghostSection", children: [] },
        ],
      },
      list: {
        columns: ["title", "ghostCol"],
        filterFields: ["ghostFilter"],
        sort: [{ attribute: "ghostSort", direction: "asc" }],
        groupBy: "ghostGroup",
      },
    }
    expect(await errorsOf({ [PARTY]: party(presentation) })).toEqual([
      `reference.unresolved ${PARTY} /presentation/form/elements/0/attribute`,
      `reference.unresolved ${PARTY} /presentation/form/elements/1/visibleWhen/attribute`,
      `reference.unresolved ${PARTY} /presentation/form/elements/2/children/1/attribute`,
      `reference.unresolved ${PARTY} /presentation/form/elements/3/section`,
      `reference.unresolved ${PARTY} /presentation/list/columns/1`,
      `reference.unresolved ${PARTY} /presentation/list/filterFields/0`,
      `reference.unresolved ${PARTY} /presentation/list/groupBy`,
      `reference.unresolved ${PARTY} /presentation/list/sort/0/attribute`,
    ])
  })

  it("resolves a column in the context of its tabular section", async () => {
    // `price` є лише в `lines`: у `others` її немає, хоч ім'я існує в сусідній ТЧ.
    const presentation = form([
      {
        type: "table",
        section: "others",
        children: [{ type: "column", attribute: "price" }],
      },
    ])
    expect(await errorsOf({ [PARTY]: party(presentation) })).toEqual([
      `reference.unresolved ${PARTY} /presentation/form/elements/0/children/0/attribute`,
    ])
  })

  it("does not take a tabular section for an attribute or the reverse", async () => {
    const presentation = form([
      { type: "field", attribute: "lines" },
      { type: "table", section: "title", children: [] },
    ])
    expect(await errorsOf({ [PARTY]: party(presentation) })).toEqual([
      `reference.unresolved ${PARTY} /presentation/form/elements/0/attribute`,
      `reference.unresolved ${PARTY} /presentation/form/elements/1/section`,
    ])
  })

  it("reports a related list attribute that the related object lacks", async () => {
    const order = catalog("Order", {
      attributes: [attribute("party")],
    })
    const ok = form([
      {
        type: "relatedList",
        id: uuid(710),
        object: { kind: "Catalog", name: "Order" },
        attribute: "party",
      },
    ])
    expect(await errorsOf({ [PARTY]: party(ok), [ORDER]: order })).toEqual([])
    const bad = form([
      {
        type: "relatedList",
        id: uuid(710),
        object: { kind: "Catalog", name: "Order" },
        attribute: "nobody",
      },
    ])
    expect(await errorsOf({ [PARTY]: party(bad), [ORDER]: order })).toEqual([
      `reference.unresolved ${PARTY} /presentation/form/elements/0/attribute`,
    ])
  })

  it("reports a component or a related object that does not exist", async () => {
    const presentation = form([
      { type: "component", id: uuid(711), component: "Missing" },
      {
        type: "relatedList",
        id: uuid(712),
        object: { kind: "Catalog", name: "Nowhere" },
        attribute: "party",
      },
    ])
    expect(await errorsOf({ [PARTY]: party(presentation) })).toEqual([
      `reference.unresolved ${PARTY} /presentation/form/elements/0/component`,
      `reference.unresolved ${PARTY} /presentation/form/elements/1/object`,
    ])
  })

  it("refuses a command action that is not a custom action of the object", async () => {
    const command = (n: number, action: string) => ({
      id: uuid(n),
      action,
      placement: "bar",
      title: { uk: "Д" },
    })
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        [PARTY]: party(
          // Стандартна дія виду (`update`) — теж не ім'я для `action`.
          { commands: [command(713, "ghost"), command(714, "update")] },
          APPROVE
        ),
      })
    )
    expect(brief(result)).toEqual([
      `interface.command-action-unknown ${PARTY} /presentation/commands/0/action`,
      `interface.command-action-unknown ${PARTY} /presentation/commands/1/action`,
    ])
    expect(result.diagnostics[0]!.params).toEqual({
      name: "ghost",
      kind: "Catalog",
      object: "Party",
      actions: "approve",
    })
  })

  it("leaves the name in requires to the later check", async () => {
    const presentation = {
      commands: [
        {
          id: uuid(715),
          handler: "notify",
          requires: "update",
          placement: "bar",
          title: { uk: "Д" },
        },
      ],
    }
    const result = await compile(
      metaFiles({
        "project.meta.json": project({ interface: { handlers: ["notify"] } }),
        [PARTY]: party(presentation),
      })
    )
    expect(brief(result)).toEqual([])
    expect(
      result.model!.references.filter((r) =>
        r.from.pointer.startsWith("/presentation/commands")
      )
    ).toEqual([])
  })

  it("refuses an id on a standard command and asks for none", async () => {
    const standard = { standard: "create", placement: "bar" }
    expect(
      await errorsOf({ [PARTY]: party({ commands: [standard] }) })
    ).toEqual([])
    expect(
      await errorsOf({
        [PARTY]: party({ commands: [{ ...standard, id: uuid(716) }] }),
      })
    ).toEqual([
      `interfaceCommand.standard-id ${PARTY} /presentation/commands/0/id`,
    ])
  })
})

describe("one field per attribute in a form", () => {
  it("reports the second field of an attribute, also across groups and contributions", async () => {
    const presentation = {
      form: {
        elements: [
          { type: "field", attribute: "title" },
          {
            type: "group",
            id: uuid(720),
            children: [{ type: "field", attribute: "title" }],
          },
        ],
      },
      contributions: [
        { slot: "side", element: { type: "field", attribute: "title" } },
      ],
    }
    expect(await errorsOf({ [PARTY]: party(presentation) })).toEqual([
      `form.element-duplicate ${PARTY} /presentation/contributions/0/element/attribute`,
      `form.element-duplicate ${PARTY} /presentation/form/elements/1/children/0/attribute`,
    ])
  })

  it("reports a repeated column only inside one table", async () => {
    const presentation = {
      form: {
        elements: [
          {
            type: "table",
            section: "lines",
            children: [
              { type: "column", attribute: "qty" },
              { type: "column", attribute: "qty" },
            ],
          },
          {
            type: "table",
            section: "others",
            children: [{ type: "column", attribute: "qty" }],
          },
        ],
      },
    }
    expect(await errorsOf({ [PARTY]: party(presentation) })).toEqual([
      `form.element-duplicate ${PARTY} /presentation/form/elements/0/children/1/attribute`,
    ])
  })

  it("reports a second table of one tabular section, naming the section and both places", async () => {
    const presentation = {
      form: {
        elements: [
          { type: "table", section: "lines", children: [] },
          {
            type: "group",
            id: uuid(721),
            children: [{ type: "table", section: "lines", children: [] }],
          },
        ],
      },
    }
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        [PARTY]: party(presentation),
      })
    )
    const found = result.diagnostics.filter(
      (d) => d.code === "form.element-duplicate"
    )
    expect(found.map((d) => d.pointer)).toEqual([
      "/presentation/form/elements/1/children/0/section",
    ])
    expect(found[0]!.message).toContain('"lines"')
    expect(found[0]!.message).toContain("/presentation/form/elements/0/section")
    expect(found[0]!.message).toContain(
      "/presentation/form/elements/1/children/0/section"
    )
  })

  it("tells the agent what to do", async () => {
    const result = await compile(
      metaFiles({
        "project.meta.json": project(),
        [PARTY]: party({
          form: {
            elements: [
              { type: "field", attribute: "title" },
              { type: "field", attribute: "title" },
            ],
          },
        }),
      })
    )
    const found = result.diagnostics.find(
      (d) => d.code === "form.element-duplicate"
    )
    expect(found?.message).toContain("title")
    expect(found?.hint).toContain("remove the repeated element")
  })
})

describe("references of the interface kinds to objects", () => {
  const component = (extra: Json = {}) => ({
    id: uuid(730),
    kind: "InterfaceComponent",
    name: "Panel",
    ...extra,
  })
  const subsystem = (name: string, id: number, items: unknown[]) => ({
    id: uuid(id),
    kind: "Subsystem",
    name,
    items,
  })

  it("accepts a subsystem over objects, commands and a nested subsystem", async () => {
    expect(
      await errorsOf({
        [PARTY]: party(
          {
            commands: [
              {
                id: uuid(732),
                action: "approve",
                placement: "bar",
                title: { uk: "Д" },
              },
            ],
          },
          APPROVE
        ),
        [MENU]: subsystem("Menu", 731, [
          { type: "object", object: { kind: "Catalog", name: "Party" } },
          {
            type: "command",
            object: { kind: "Catalog", name: "Party" },
            command: uuid(732),
          },
          { type: "subsystem", subsystem: { kind: "Subsystem", name: "Sub" } },
        ]),
        [SUB]: subsystem("Sub", 733, []),
      })
    ).toEqual([])
  })

  it("accepts a command item that names a standard command by its derived id", async () => {
    expect(
      await errorsOf({
        [PARTY]: party(undefined, { id: uuid(500) }),
        [MENU]: subsystem("Menu", 731, [
          {
            type: "command",
            object: { kind: "Catalog", name: "Party" },
            command: `${uuid(500)}#command:create`,
          },
        ]),
      })
    ).toEqual([])
  })

  it("reports an unknown object of a command item and of a nested subsystem", async () => {
    expect(
      await errorsOf({
        [MENU]: subsystem("Menu", 731, [
          {
            type: "command",
            object: { kind: "Catalog", name: "Nope" },
            command: uuid(732),
          },
          { type: "subsystem", subsystem: { kind: "Subsystem", name: "Gone" } },
        ]),
      })
    ).toEqual([
      `reference.unresolved ${MENU} /items/0/object`,
      `reference.unresolved ${MENU} /items/1/subsystem`,
    ])
  })

  // Об'єкт пункту — вид з поданням, звіт чи регістр: іншого клієнт не покаже.
  it("takes as an item object only a kind a person can open", async () => {
    const register = {
      id: uuid(770),
      kind: "InformationRegister",
      name: "Rates",
      physicalName: "rates",
      kindLabel: "rates",
      periodicity: "NonPeriodic",
      dimensions: [attribute("party")],
      resources: [attribute("rate")],
    }
    const object = (kind: string, name: string) => ({ kind, name })
    expect(
      await errorsOf({
        [PARTY]: party(undefined),
        "documents/Bill/Bill.meta.json": document("Bill"),
        [COLOR]: color(),
        "information-registers/Rates/Rates.meta.json": register,
        "custom-tables/Log/Log.meta.json": customTable("Log"),
        [MENU]: subsystem("Menu", 731, [
          { type: "object", object: object("Catalog", "Party") },
          { type: "object", object: object("Document", "Bill") },
          { type: "object", object: object("Enumeration", "Color") },
          { type: "object", object: object("InformationRegister", "Rates") },
          {
            type: "command",
            object: object("CustomTable", "Log"),
            command: uuid(732),
          },
        ]),
      })
    ).toEqual(
      [2, 4].map((i) => `interface.target-kind ${MENU} /items/${i}/object`)
    )
  })

  it("rejects a nested subsystem of another kind", async () => {
    expect(
      await errorsOf({
        [PARTY]: party(undefined),
        [MENU]: subsystem("Menu", 731, [
          { type: "subsystem", subsystem: { kind: "Catalog", name: "Party" } },
        ]),
      })
    ).toEqual([`interface.target-kind ${MENU} /items/0/subsystem`])
  })

  it("rejects a related list over an object without storage", async () => {
    const presentation = {
      form: {
        elements: [
          {
            type: "relatedList",
            id: uuid(722),
            object: { kind: "Subsystem", name: "Menu" },
            attribute: "party",
          },
        ],
      },
    }
    expect(
      await errorsOf({
        [PARTY]: party(presentation),
        [MENU]: subsystem("Menu", 731, []),
      })
    ).toEqual([
      `interface.target-kind ${PARTY} /presentation/form/elements/0/object`,
    ])
  })

  it("takes a related list over a catalog, a document or a register only", async () => {
    const targets = [
      {
        kind: "Catalog",
        name: "Order",
        file: ORDER,
        data: catalog("Order", { attributes: [attribute("party")] }),
        attribute: "party",
      },
      {
        kind: "Document",
        name: "Bill",
        file: "documents/Bill/Bill.meta.json",
        data: document("Bill", { attributes: [attribute("party")] }),
        attribute: "party",
      },
      {
        kind: "InformationRegister",
        name: "Rates",
        file: "information-registers/Rates/Rates.meta.json",
        data: {
          id: uuid(770),
          kind: "InformationRegister",
          name: "Rates",
          physicalName: "rates",
          kindLabel: "rates",
          periodicity: "NonPeriodic",
          dimensions: [attribute("party")],
          resources: [attribute("rate")],
        },
        attribute: "party",
      },
      {
        kind: "Constant",
        name: "Rate",
        file: "constants/Rate/Rate.meta.json",
        data: {
          id: uuid(772),
          kind: "Constant",
          name: "Rate",
          physicalName: "rate",
          kindLabel: "rate",
          type: "Integer",
        },
        attribute: "value",
      },
      {
        kind: "CustomTable",
        name: "Log",
        file: "custom-tables/Log/Log.meta.json",
        data: customTable("Log", {
          scope: "none",
          columns: [
            {
              id: uuid(724),
              name: "party",
              physicalName: "party",
              type: "UUID",
              notNull: true,
            },
          ],
        }),
        attribute: "party",
      },
    ]
    const presentation = {
      form: {
        elements: targets.map((t, i) => ({
          type: "relatedList",
          id: uuid(780 + i),
          object: { kind: t.kind, name: t.name },
          attribute: t.attribute,
        })),
      },
    }
    const errors = await errorsOf({
      [PARTY]: party(presentation),
      ...Object.fromEntries(targets.map((t) => [t.file, t.data])),
    })
    // Елементи 0–2 — довідник, документ і регістр: їх приймають.
    expect(errors).toEqual(
      [3, 4].map(
        (i) =>
          `interface.target-kind ${PARTY} /presentation/form/elements/${i}/object`
      )
    )
  })

  it("reports an unknown object of a subsystem item", async () => {
    expect(
      await errorsOf({
        [MENU]: subsystem("Menu", 731, [
          { type: "object", object: { kind: "Catalog", name: "Nope" } },
        ]),
      })
    ).toEqual([`reference.unresolved ${MENU} /items/0/object`])
  })

  it("rejects a read query over an object without storage", async () => {
    expect(
      await errorsOf({
        [PARTY]: party(undefined),
        [PANEL]: component({
          readQueries: [
            {
              object: { kind: "InterfaceComponent", name: "Panel" },
              keyAttribute: "title",
            },
          ],
        }),
      })
    ).toEqual([`interface.target-kind ${PANEL} /readQueries/0/object`])
  })

  it("resolves the key attribute of a read query and reports a missing one", async () => {
    const query = (keyAttribute: string) =>
      component({
        readQueries: [
          { object: { kind: "Catalog", name: "Party" }, keyAttribute },
        ],
      })
    const target = party(undefined, {
      attributes: [
        attribute("lead", {
          type: "Ref",
          ref: { kind: "Catalog", name: "Party" },
        }),
      ],
    })
    expect(await errorsOf({ [PARTY]: target, [PANEL]: query("lead") })).toEqual(
      []
    )
    expect(
      await errorsOf({ [PARTY]: target, [PANEL]: query("ghost") })
    ).toEqual([`reference.unresolved ${PANEL} /readQueries/0/keyAttribute`])
  })

  it("checks a Ref parameter default like an attribute default", async () => {
    const parameter = (target: Json, defaultValue: string) =>
      component({
        parameters: { tint: { type: "Ref", ref: target, defaultValue } },
      })
    const enumeration = { kind: "Enumeration", name: "Color" }
    expect(
      await errorsOf({
        [COLOR]: color(),
        [PANEL]: parameter(enumeration, "Red"),
      })
    ).toEqual([])
    expect(
      await errorsOf({
        [COLOR]: color(),
        [PANEL]: parameter(enumeration, "Green"),
      })
    ).toEqual([
      `reference.default-unknown-value ${PANEL} /parameters/tint/defaultValue`,
    ])
    // Посилання на таблицю не має літерала значення — як у реквізиту.
    expect(
      await errorsOf({
        [PARTY]: party(undefined),
        [PANEL]: parameter({ kind: "Catalog", name: "Party" }, "someone"),
      })
    ).toEqual([
      `reference.default-to-table ${PANEL} /parameters/tint/defaultValue`,
    ])
  })

  it("checks the target of a Ref parameter like any value-type Ref", async () => {
    const parameter = (name: string) =>
      component({
        parameters: {
          owner: { type: "Ref", ref: { kind: "Catalog", name } },
        },
      })
    expect(
      await errorsOf({ [PARTY]: party(undefined), [PANEL]: parameter("Party") })
    ).toEqual([])
    expect(await errorsOf({ [PANEL]: parameter("Nope") })).toEqual([
      `reference.unresolved ${PANEL} /parameters/owner/ref`,
    ])
    // Ціль без права бути значенням `Ref` відхиляє те саме правило, що й у реквізиту.
    expect(
      await errorsOf({
        [PANEL]: component({
          parameters: {
            owner: {
              type: "Ref",
              ref: { kind: "Subsystem", name: "Menu" },
            },
          },
        }),
        [MENU]: subsystem("Menu", 731, []),
      })
    ).toEqual([`reference.not-referenceable ${PANEL} /parameters/owner/ref`])
  })
})

/** Усі `id` усіх файлів метаданих — відсортований перелік. */
function idsOf(files: ReadonlyMap<string, string>): string[] {
  const found: string[] = []
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk)
    else if (typeof node === "object" && node !== null) {
      for (const [key, value] of Object.entries(node)) {
        if (key === "id" && typeof value === "string") found.push(value)
        else walk(value)
      }
    }
  }
  for (const [path, text] of files) {
    if (path.endsWith(".meta.json")) walk(JSON.parse(text))
  }
  return found.sort()
}

describe("rename cascades into the presentation and the interface kinds", () => {
  const rename = async (
    files: ReadonlyMap<string, string>,
    target: ElementTarget,
    newName: string
  ) => {
    const result = await renameElement(files, { target, newName })
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    expect(result.ok).toBe(true)
    const after = applyChanges(files, result.changes)
    // Перейменування змінює ім'я, а не ідентичність: id елементів моделі,
    // елементів форми й об'єктів ті самі (файли об'єкта можуть переїхати).
    expect(idsOf(after)).toEqual(idsOf(files))
    return after
  }
  const presentationOf = (files: ReadonlyMap<string, string>, path: string) =>
    json(files, path).presentation as Json

  it("renames an attribute in form, list, visibleWhen, filter and a related list", async () => {
    const after = await rename(
      readReferenceDomain(),
      { kind: "Document", name: "ServiceAccrual", element: ["counterparty"] },
      "customer"
    )
    const accrual = presentationOf(after, ACCRUAL) as {
      form: { elements: { attribute?: string }[] }
      list: {
        columns: string[]
        filterFields: string[]
      }
    }
    expect(accrual.form.elements[0]!.attribute).toBe("customer")
    expect(accrual.list.columns).toEqual(["customer", "contract"])
    expect(accrual.list.filterFields).toEqual(["customer", "accrualKind"])
    // Реквізит-посилання пов'язаного списку лежить в іншому об'єкті.
    const related = (
      presentationOf(after, COUNTERPARTY) as {
        form: { elements: { attribute: string }[] }
      }
    ).form.elements[1]!
    expect(related.attribute).toBe("customer")
    // Запит читання компонента називає той самий реквізит.
    expect(
      (
        json(after, RECORD_SUMMARY).readQueries as { keyAttribute: string }[]
      )[0]!.keyAttribute
    ).toBe("customer")
  })

  it("renames an attribute named by the default sort", async () => {
    // Посилання не сортується, а приклад сортує за стандартною датою, тож
    // сортування за власним реквізитом тест дописує сам.
    const files = new Map(readReferenceDomain())
    const source = JSON.parse(files.get(ACCRUAL)!) as {
      presentation: { list: { sort: object[] } }
    }
    source.presentation.list.sort.push({
      attribute: "comment",
      direction: "asc",
    })
    files.set(ACCRUAL, JSON.stringify(source, null, 2))
    const after = await rename(
      files,
      { kind: "Document", name: "ServiceAccrual", element: ["comment"] },
      "note"
    )
    const accrual = presentationOf(after, ACCRUAL) as {
      list: { sort: { attribute: string }[] }
    }
    expect(accrual.list.sort.map((entry) => entry.attribute)).toEqual([
      "date",
      "note",
    ])
  })

  it("renames an attribute used by visibleWhen and a variant filter", async () => {
    const afterContract = await rename(
      readReferenceDomain(),
      { kind: "Document", name: "ServiceAccrual", element: ["contract"] },
      "agreement"
    )
    const accrual = presentationOf(afterContract, ACCRUAL) as {
      form: { elements: { visibleWhen?: { attribute: string } }[] }
    }
    expect(accrual.form.elements[1]!.visibleWhen!.attribute).toBe("agreement")
    const afterComment = await rename(
      readReferenceDomain(),
      { kind: "Document", name: "ServiceAccrual", element: ["accrualKind"] },
      "kind"
    )
    const list = (
      presentationOf(afterComment, ACCRUAL) as {
        list: { variants: { filter: { attribute: string } }[] }
      }
    ).list
    expect(list.variants[0]!.filter.attribute).toBe("kind")
  })

  it("renames a tabular section and a column of it", async () => {
    const afterSection = await rename(
      readReferenceDomain(),
      { kind: "Document", name: "ServiceAccrual", element: ["services"] },
      "works"
    )
    const table = (
      presentationOf(afterSection, ACCRUAL) as {
        form: { elements: { section?: string }[] }
      }
    ).form.elements[2]!
    expect(table.section).toBe("works")
    const afterColumn = await rename(
      readReferenceDomain(),
      {
        kind: "Document",
        name: "ServiceAccrual",
        element: ["services", "serviceName"],
      },
      "workName"
    )
    const columns = (
      presentationOf(afterColumn, ACCRUAL) as {
        form: { elements: { children?: { attribute: string }[] }[] }
      }
    ).form.elements[2]!.children!
    expect(columns.map((c) => c.attribute)).toEqual([
      "workName",
      "quantity",
      "amount",
    ])
  })

  it("keeps the same-named column of another section untouched (section context)", async () => {
    const files = new Map(readReferenceDomain())
    const accrual = json(files, ACCRUAL)
    const presentation = accrual.presentation as {
      form: { elements: unknown[] }
    }
    // `amount` є і в `services`, і в `performers`: колонка адресується разом з ТЧ.
    presentation.form.elements.push({
      type: "table",
      section: "performers",
      // `performer` — обов'язковий: без колонки форма не компілюється.
      children: [
        { type: "column", attribute: "amount" },
        { type: "column", attribute: "performer" },
      ],
    })
    files.set(ACCRUAL, JSON.stringify(accrual))
    const after = await rename(
      files,
      {
        kind: "Document",
        name: "ServiceAccrual",
        element: ["services", "amount"],
      },
      "total"
    )
    const elements = (
      presentationOf(after, ACCRUAL) as {
        form: {
          elements: { section?: string; children?: { attribute: string }[] }[]
        }
      }
    ).form.elements
    expect(elements.at(-1)!.section).toBe("performers")
    expect(elements.at(-1)!.children![0]!.attribute).toBe("amount")
    expect(elements[2]!.section).toBe("services")
    expect(elements[2]!.children![2]!.attribute).toBe("total")
  })

  it("renames a custom action named by a command, as action and as requires", async () => {
    const files = metaFiles({
      "project.meta.json": project({ interface: { handlers: ["notify"] } }),
      [PARTY]: party(
        {
          commands: [
            {
              id: uuid(741),
              action: "approve",
              placement: "bar",
              title: { uk: "А" },
            },
            {
              id: uuid(742),
              handler: "notify",
              requires: "approve",
              placement: "menu",
              title: { uk: "Б" },
            },
          ],
        },
        { customActions: [{ id: uuid(740), name: "approve" }] }
      ),
    })
    const after = await rename(
      files,
      { kind: "Catalog", name: "Party", element: ["approve"] },
      "confirm"
    )
    const commands = (presentationOf(after, PARTY) as { commands: Json[] })
      .commands
    expect(commands[0]!.action).toBe("confirm")
    expect(commands[1]!.requires).toBe("confirm")
  })

  it("renames an object in a related list, a subsystem item and a read query", async () => {
    const after = await rename(
      readReferenceDomain(),
      { kind: "Document", name: "ServiceAccrual" },
      "Accrual"
    )
    const related = (
      presentationOf(after, COUNTERPARTY) as {
        form: { elements: { object?: { name: string } }[] }
      }
    ).form.elements[1]!
    expect(related.object!.name).toBe("Accrual")
    const items = json(after, SERVICE).items as {
      object: { name: string }
    }[]
    expect(items.map((i) => i.object.name)).toEqual(["Counterparty", "Accrual"])
    const queries = json(after, RECORD_SUMMARY).readQueries as {
      object: { name: string }
    }[]
    expect(queries[0]!.object.name).toBe("Accrual")
  })

  it("renames a component in the form and the target of a Ref parameter", async () => {
    const afterComponent = await rename(
      readReferenceDomain(),
      { kind: "InterfaceComponent", name: "RecordSummary" },
      "Digest"
    )
    const component = (
      presentationOf(afterComponent, ACCRUAL) as {
        form: { elements: { component?: string }[] }
      }
    ).form.elements[3]!
    expect(component.component).toBe("Digest")
    const afterObject = await rename(
      readReferenceDomain(),
      { kind: "Catalog", name: "Counterparty" },
      "Customer"
    )
    const parameters = json(afterObject, RECORD_SUMMARY).parameters as {
      owner: { ref: { name: string } }
    }
    expect(parameters.owner.ref.name).toBe("Customer")
    const items = json(afterObject, SERVICE).items as {
      object: { name: string }
    }[]
    expect(items[0]!.object.name).toBe("Customer")
  })

  it("renames an enumeration value named by a Ref parameter default", async () => {
    const files = metaFiles({
      "project.meta.json": project(),
      [COLOR]: color(),
      [PANEL]: {
        id: uuid(730),
        kind: "InterfaceComponent",
        name: "Panel",
        parameters: {
          tint: {
            type: "Ref",
            ref: { kind: "Enumeration", name: "Color" },
            defaultValue: "Red",
          },
        },
      },
    })
    const after = await rename(
      files,
      { kind: "Enumeration", name: "Color", element: ["Red"] },
      "Crimson"
    )
    const parameters = json(after, PANEL).parameters as {
      tint: { defaultValue: string }
    }
    expect(parameters.tint.defaultValue).toBe("Crimson")
  })

  it("renames a nested subsystem", async () => {
    const files = metaFiles({
      "project.meta.json": project(),
      [MENU]: {
        id: uuid(731),
        kind: "Subsystem",
        name: "Menu",
        items: [
          { type: "subsystem", subsystem: { kind: "Subsystem", name: "Sub" } },
        ],
      },
      [SUB]: { id: uuid(733), kind: "Subsystem", name: "Sub" },
    })
    const after = await rename(
      files,
      { kind: "Subsystem", name: "Sub" },
      "Inner"
    )
    const items = json(after, MENU).items as {
      subsystem: { name: string }
    }[]
    expect(items[0]!.subsystem.name).toBe("Inner")
  })
})
