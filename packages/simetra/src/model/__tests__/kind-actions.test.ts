import { describe, it, expect } from "vitest"
import {
  catalogSchema,
  constantSchema,
  documentSchema,
  informationRegisterSchema,
} from "../schemas"
import { KIND_REGISTRY } from "../kinds/registry"
import {
  STANDARD_ACTIONS,
  actionRequires,
  closeRequires,
  TWO_WAY_ACTIONS,
} from "../kinds/actions"
import {
  PLATFORM_ACTIONS,
  provisionPrincipalMemberAction,
  provisionPrincipalUsersAction,
} from "../kinds/actions"
import { parsePublicRead } from "../schemas/public-read"

const ID = "3f2b8a52-6d1e-4c0a-9b7e-5a1c2d3e4f50"
const base = (kind: string) => ({ id: ID, kind, name: "Sample" })

const minimalCatalog = catalogSchema.parse(base("Catalog"))
const minimalDocument = documentSchema.parse(base("Document"))
const minimalConstant = constantSchema.parse({
  ...base("Constant"),
  type: "Integer",
})

const registerActions = (overrides: Record<string, unknown>) =>
  KIND_REGISTRY.InformationRegister.actions(
    informationRegisterSchema.parse({
      ...base("InformationRegister"),
      periodicity: "NonPeriodic",
      ...overrides,
    })
  )

describe("actions(obj)", () => {
  it("gives a catalog the reference vocabulary with read-only edges", () => {
    const actions = KIND_REGISTRY.Catalog.actions(minimalCatalog)
    expect(actions.map((a) => [a.name, actionRequires(a)])).toEqual([
      ["read", []],
      ["create", ["read"]],
      ["update", ["read"]],
      ["markDeletion", ["read"]],
      ["delete", ["read"]],
    ])
    expect(actions.find((a) => a.name === "markDeletion")!.effects).toEqual({
      dml: ["update"],
      header: ["deletionMark"],
      tabularSections: false,
    })
  })

  it("chains document posting: post requires update, unpost requires post", () => {
    const actions = KIND_REGISTRY.Document.actions(minimalDocument)
    const close = closeRequires(
      actions.map((a) => ({ name: a.name, requires: actionRequires(a) }))
    )
    expect(close.get("unpost")).toEqual(["post", "read", "update"])
    // Вимога не переносить ефектів: post пише лише ознаку проведення (коли й
    // ким), не шапку й ТЧ.
    for (const name of ["post", "unpost"]) {
      expect(actions.find((a) => a.name === name)!.effects).toEqual({
        dml: ["update"],
        header: ["posted", "postedAt", "postedBy"],
        tabularSections: false,
      })
    }
  })

  it("marks tabular sections only for kinds that have them", () => {
    const update = (kind: "Catalog" | "Constant", obj: unknown) =>
      KIND_REGISTRY[kind].actions(obj).find((a) => a.name === "update")!
    expect(update("Catalog", minimalCatalog).effects.tabularSections).toBe(true)
    expect(update("Constant", minimalConstant).effects.tabularSections).toBe(
      false
    )
  })

  // ADR-0191: `append` пише без права читання, `write` вимагає обох; кожен DML
  // має рівно одну природну дію, тож вставку судить `append`.
  it("gives an independent information register append without read and write over it", () => {
    const actions = registerActions({ writeMode: "Independent" })
    expect(actions.map((a) => [a.name, actionRequires(a)])).toEqual([
      ["read", []],
      ["append", []],
      ["write", ["append", "read"]],
    ])
    expect(
      actions.map((a) => [a.name, a.natural ?? false, a.effects.dml])
    ).toEqual([
      ["read", false, []],
      ["append", true, ["insert"]],
      ["write", true, ["update", "delete"]],
    ])
    expect(
      registerActions({ writeMode: "RecorderSubordinate" }).map((a) => a.name)
    ).toEqual(["read"])
  })

  // ADR-0205: заборона знімає лише `append`; назва поза словником виду нічого
  // не знімала б мовчки.
  it("denies append together with read and write, and nothing else", () => {
    const actions = registerActions({ writeMode: "Independent" })
    expect(
      actions.flatMap((a) => (a.deniedWith ? [[a.name, a.deniedWith]] : []))
    ).toEqual([["append", ["read", "write"]]])
    const names = actions.map((a) => a.name)
    expect(names).toEqual(expect.arrayContaining(["read", "write"]))
    for (const [kind, object] of [
      ["Catalog", minimalCatalog],
      ["Document", minimalDocument],
      ["Constant", minimalConstant],
    ] as const)
      expect(
        KIND_REGISTRY[kind].actions(object).filter((a) => a.deniedWith),
        kind
      ).toEqual([])
  })

  it("lets a constant insert or update its value", () => {
    expect(
      KIND_REGISTRY.Constant.actions(minimalConstant).find(
        (a) => a.name === "update"
      )!.effects.dml
    ).toEqual(["insert", "update"])
  })

  it("gives kinds without rows no actions", () => {
    for (const kind of [
      "Enumeration",
      "PgEnum",
      "EventSubscription",
    ] as const) {
      expect(KIND_REGISTRY[kind].actions({}), kind).toEqual([])
    }
  })

  // Спека звітів §6: право на звіт не дає даних, тож ребра `read` немає.
  it("gives a report the use action alone, without DML and without read", () => {
    const actions = KIND_REGISTRY.Report.actions({})
    expect(actions.map((a) => [a.name, actionRequires(a)])).toEqual([
      ["use", []],
    ])
    expect(actions[0]!.effects).toEqual({
      dml: [],
      header: [],
      tabularSections: false,
    })
    for (const def of Object.values(KIND_REGISTRY))
      if (def.kind !== "Report")
        expect(
          def.actions({}).map((a) => a.name),
          def.kind
        ).not.toContain("use")
  })

  it("rejects a requirement cycle in the closure", () => {
    expect(() =>
      closeRequires([
        { name: "a", requires: ["b"] },
        { name: "b", requires: ["a"] },
      ])
    ).toThrow(/cycle/)
  })

  it("declares extents and container facts in the registry", () => {
    expect(KIND_REGISTRY.Catalog.rightsExtents).toEqual([
      "any",
      "own",
      "dimension",
    ])
    expect(KIND_REGISTRY.AccumulationRegister.rightsExtents).toEqual([
      "any",
      "dimension",
    ])
    expect(KIND_REGISTRY.Constant.rightsExtents).toEqual(["any"])
    expect(KIND_REGISTRY.CustomTable.rightsExtents).toEqual([])
    expect(KIND_REGISTRY.Catalog.rightsContainer).toBe(true)
    expect(KIND_REGISTRY.Catalog.rightsBinding).toBe(true)
    expect(KIND_REGISTRY.Document.rightsBinding).toBe(true)
    expect(KIND_REGISTRY.Document.rightsContainer).toBeUndefined()
  })
})

describe("conditional publicRead (Р-D1-1, Р-D1-8)", () => {
  const conditional = catalogSchema.parse({
    ...base("Catalog"),
    publicRead: { role: "anon", published: true },
  })
  const columnNames = (obj: unknown) =>
    KIND_REGISTRY.Catalog.standardColumns(obj, undefined).map(
      (c) => c.logicalName
    )

  it("the schema accepts the string form and the object form, nothing else", () => {
    expect(
      catalogSchema.parse({ ...base("Catalog"), publicRead: "anon" }).publicRead
    ).toBe("anon")
    expect(conditional.publicRead).toEqual({ role: "anon", published: true })
    for (const publicRead of [
      { role: "anon", published: false },
      { role: "anon" },
      { role: "service", published: true },
      { role: "anon", published: true, extra: 1 },
    ]) {
      expect(
        catalogSchema.safeParse({ ...base("Catalog"), publicRead }).success,
        JSON.stringify(publicRead)
      ).toBe(false)
    }
  })

  it("the column and the actions exist only for the conditional form", () => {
    const published = KIND_REGISTRY.Catalog.standardColumns(
      conditional,
      undefined
    ).find((c) => c.logicalName === "published")
    expect(published).toMatchObject({
      physicalName: "published",
      type: { type: "Boolean" },
      notNull: true,
      default: "false",
    })
    for (const publicRead of [undefined, "anon"]) {
      const plain = catalogSchema.parse({ ...base("Catalog"), publicRead })
      expect(columnNames(plain)).not.toContain("published")
      expect(
        KIND_REGISTRY.Catalog.actions(plain).map((a) => a.name)
      ).not.toContain("publish")
    }
    const actions = KIND_REGISTRY.Catalog.actions(conditional)
    expect(actions.map((a) => [a.name, actionRequires(a)]).slice(-2)).toEqual([
      ["publish", ["read"]],
      ["unpublish", ["read"]],
    ])
    expect(actions.find((a) => a.name === "publish")!.transition).toEqual({
      column: "published",
      from: false,
      to: true,
    })
    expect(actions.find((a) => a.name === "unpublish")!.transition).toEqual({
      column: "published",
      from: true,
      to: false,
    })
    expect(STANDARD_ACTIONS).toEqual(
      expect.arrayContaining(["publish", "unpublish"])
    )
  })

  it("parsePublicRead gives the role and the flag of both forms", () => {
    expect(parsePublicRead(undefined)).toBeUndefined()
    expect(parsePublicRead("authenticated")).toEqual({
      role: "authenticated",
      conditional: false,
    })
    expect(parsePublicRead({ role: "anon", published: true })).toEqual({
      role: "anon",
      conditional: true,
    })
  })
})

describe("provisionPrincipal", () => {
  it("is one word of the vocabulary and of the platform actions", () => {
    expect(STANDARD_ACTIONS).toContain("provisionPrincipal")
    expect(PLATFORM_ACTIONS.has("provisionPrincipal")).toBe(true)
    expect(provisionPrincipalMemberAction.name).toBe("provisionPrincipal")
    expect(provisionPrincipalUsersAction.name).toBe("provisionPrincipal")
  })

  it("updates the member row on a membership catalog and inserts on Users", () => {
    expect(provisionPrincipalMemberAction.effects.dml).toEqual(["update"])
    expect(provisionPrincipalUsersAction.effects.dml).toEqual(["insert"])
    // Заголовок дає контракт прав, а не дія.
    for (const action of [
      provisionPrincipalMemberAction,
      provisionPrincipalUsersAction,
    ]) {
      expect(action.effects.header).toEqual([])
      expect(action.platform).toBe(true)
    }
  })

  it("is in no kind's own vocabulary", () => {
    const actions = KIND_REGISTRY.Catalog.actions(minimalCatalog)
    expect(actions.map((a) => a.name)).not.toContain("provisionPrincipal")
  })
})

const CONDITIONAL_PUBLIC_READS: unknown[] = [{ role: "anon", published: true }]

describe("TWO_WAY_ACTIONS", () => {
  // Факт збирається зі списку констант дій, тож тест обходить кожен вид
  // реєстру: двобічна дія, якої немає в наборі, провалить його.
  const extras: Record<string, unknown>[] = [
    {},
    { type: "Integer" },
    { periodicity: "NonPeriodic" },
    { values: ["a"] },
    { assignedOn: "global" },
    {
      sources: [{ providerTable: "better_auth.user" }],
      event: "onWrite",
      handler: { name: "h" },
    },
    { columns: [{ name: "title", type: "Text" }] },
    {
      sources: [
        { name: "stock", object: { kind: "AccumulationRegister", name: "S" } },
      ],
      fields: [],
      measures: [],
      variants: [
        {
          name: "main",
          period: { named: "today" },
          parts: [{ rows: [{ groups: [] }] }],
          measures: ["qty"],
        },
      ],
    },
  ]
  const publicReads = [undefined, ...CONDITIONAL_PUBLIC_READS]
  const samples = Object.values(KIND_REGISTRY).flatMap((def) => {
    const objects = extras.flatMap((extra) =>
      publicReads.map((publicRead) =>
        def.schema.safeParse({
          ...base(def.kind),
          ...extra,
          ...(publicRead === undefined ? {} : { publicRead }),
        })
      )
    )
    const parsed = objects.filter((r) => r.success).map((r) => r.data)
    expect(parsed.length, def.kind).toBeGreaterThan(0)
    return parsed.flatMap((obj) => def.actions(obj))
  })

  it("holds exactly the actions with a transition and no direction", () => {
    const twoWay = new Set(
      samples
        .filter(
          (a) =>
            a.transition !== undefined &&
            a.transition.from === undefined &&
            a.transition.to === undefined
        )
        .map((a) => a.name)
    )
    expect([...TWO_WAY_ACTIONS].sort()).toEqual([...twoWay].sort())
    expect(TWO_WAY_ACTIONS.size).toBeGreaterThan(0)
  })

  it("names no action that has a direction or no transition", () => {
    for (const action of samples) {
      if (
        action.transition?.from !== undefined ||
        action.transition?.to !== undefined ||
        action.transition === undefined
      ) {
        expect(TWO_WAY_ACTIONS.has(action.name), action.name).toBe(false)
      }
    }
  })
})
