import { describe, expect, it } from "vitest"
import {
  runtimeAttributeSchema,
  runtimeObjectSchema,
  runtimeSectionSchema,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeSection,
} from "../catalog"
import {
  ATTRIBUTE_COMPATIBILITY_RULES,
  OBJECT_COMPATIBILITY_RULES,
  SECTION_COMPATIBILITY_RULES,
  judgeCatalogCompatibility,
  type CatalogCompatibility,
} from "../catalog-compatibility"
import {
  OBJECT_ID,
  REGISTER_ID,
  RIGHTS_SET_ID,
  ROLE_ID,
  runtimeCatalog,
  runtimeObject,
} from "./entries"

const OTHER_ID = "00000000-0000-4000-8000-000000000201"
const OTHER_SECTION_ID = "00000000-0000-4000-8000-000000000202"

const withObject = (change: (o: RuntimeObject) => RuntimeObject) =>
  runtimeCatalog({ objects: [change(runtimeObject())] })

const mapAttribute = (
  attributes: readonly RuntimeAttribute[],
  name: string,
  change: (a: RuntimeAttribute) => RuntimeAttribute
): RuntimeAttribute[] =>
  attributes.map((a) => (a.name === name ? change(a) : a))

const withHeader = (
  name: string,
  change: (a: RuntimeAttribute) => RuntimeAttribute
) =>
  withObject((o) => ({
    ...o,
    attributes: mapAttribute(o.attributes, name, change),
  }))

const withSection = (change: (s: RuntimeSection) => RuntimeSection) =>
  withObject((o) => ({ ...o, tabularSections: o.tabularSections.map(change) }))

const withSectionAttribute = (
  name: string,
  change: (a: RuntimeAttribute) => RuntimeAttribute
) =>
  withSection((s) => ({
    ...s,
    attributes: mapAttribute(s.attributes, name, change),
  }))

const extra = (
  overrides: Partial<RuntimeAttribute> = {}
): RuntimeAttribute => ({
  name: "extra",
  column: "extra",
  pgType: "text",
  castType: "text",
  type: "String",
  required: false,
  insert: true,
  update: true,
  ...overrides,
})

const addHeader = (attribute: RuntimeAttribute) =>
  withObject((o) => ({ ...o, attributes: [...o.attributes, attribute] }))

const addSectionAttribute = (attribute: RuntimeAttribute) =>
  withSection((s) => ({ ...s, attributes: [...s.attributes, attribute] }))

const base = runtimeCatalog()
const { roles = [], rightsSets = [], registers = [] } = base
const without = <K extends keyof RuntimeCatalog>(key: K): RuntimeCatalog => {
  const copy = { ...base }
  delete copy[key]
  return copy
}

const incompatible = (
  section: keyof RuntimeCatalog,
  id?: string
): CatalogCompatibility =>
  id === undefined
    ? { status: "incompatible", section }
    : { status: "incompatible", section, id }

describe("judgeCatalogCompatibility", () => {
  it("passes a catalog against itself", () => {
    expect(judgeCatalogCompatibility(base, base)).toEqual({
      status: "compatible",
    })
  })

  // Одна несумісна пара на кожен рядок таблиці П4 §6.3 і кожне правило
  // об'єкта: правило «не судиться» на будь-якому з них робить рядок червоним.
  it.each<[string, RuntimeCatalog, RuntimeCatalog, CatalogCompatibility]>([
    [
      "another platformVersion",
      base,
      runtimeCatalog({ platformVersion: "0.0.1-test" }),
      incompatible("platformVersion"),
    ],
    [
      "another provider",
      base,
      runtimeCatalog({ provider: "supabase" }),
      incompatible("provider"),
    ],
    [
      "rightsSnapshot missing in the applied catalog",
      base,
      without("rightsSnapshot"),
      incompatible("rightsSnapshot"),
    ],
    [
      "rightsSnapshot only in the applied catalog",
      without("rightsSnapshot"),
      base,
      incompatible("rightsSnapshot"),
    ],
    [
      "selfSignUp only in the applied catalog",
      base,
      runtimeCatalog({ selfSignUp: true }),
      incompatible("selfSignUp"),
    ],
    [
      "invitations only in the applied catalog",
      base,
      runtimeCatalog({ invitations: true }),
      incompatible("invitations"),
    ],
    [
      "other adoptedFacts",
      base,
      runtimeCatalog({
        adoptedFacts: { membershipKinds: [], assignments: true },
      }),
      incompatible("adoptedFacts"),
    ],
    [
      "adoptedFacts missing in the applied catalog",
      base,
      without("adoptedFacts"),
      incompatible("adoptedFacts"),
    ],
    [
      "a host role missing in the applied catalog",
      base,
      runtimeCatalog({ roles: [] }),
      incompatible("roles", ROLE_ID),
    ],
    ...(
      [
        ["fullAccess", { fullAccess: true }],
        ["assignable", { assignable: false }],
        ["level", { level: "everyUser" }],
        ["name", { name: "Director" }],
        ["order", { order: 1 }],
      ] as const
    ).map(
      ([field, change]): [
        string,
        RuntimeCatalog,
        RuntimeCatalog,
        CatalogCompatibility,
      ] => [
        `a host role with another ${field}`,
        base,
        runtimeCatalog({ roles: roles.map((r) => ({ ...r, ...change })) }),
        incompatible("roles", ROLE_ID),
      ]
    ),
    [
      "a host rights set missing in the applied catalog",
      base,
      without("rightsSets"),
      incompatible("rightsSets", RIGHTS_SET_ID),
    ],
    [
      "a host rights set with another record",
      base,
      runtimeCatalog({
        rightsSets: rightsSets.map((r) => ({ ...r, name: "Purchases" })),
      }),
      incompatible("rightsSets", RIGHTS_SET_ID),
    ],
    [
      "a host register missing in the applied catalog",
      base,
      runtimeCatalog({ registers: [] }),
      incompatible("registers", REGISTER_ID),
    ],
    [
      "a host register with another record",
      base,
      runtimeCatalog({
        registers: registers.map((r) => ({ ...r, name: "Balance" })),
      }),
      incompatible("registers", REGISTER_ID),
    ],
    [
      "a host object missing in the applied catalog",
      base,
      runtimeCatalog({ objects: [] }),
      incompatible("objects", OBJECT_ID),
    ],
    // ------------------------------------------- контракт об'єкта (Рд12)
    [
      "another kernelHash",
      base,
      withObject((o) => ({ ...o, kernelHash: "1".repeat(64) })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a narrower header insert list",
      base,
      withHeader("title", (a) => ({ ...a, insert: false })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a narrower header update list",
      base,
      withHeader("title", (a) => ({ ...a, update: false })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a narrower section insert list",
      base,
      withSectionAttribute("qty", (a) => ({ ...a, insert: false })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      // Переліки читання окремо не перевірити: кожну їхню колонку вже судить
      // рівність поля (тут — `scopeColumn`), тож випадок ловить і її.
      "a removed scope column",
      base,
      withObject((o) => {
        const copy = { ...o }
        delete copy.scopeColumn
        return copy
      }),
      incompatible("objects", OBJECT_ID),
    ],
    // ----------------------------------------------------------- реквізити
    [
      "another attribute type",
      base,
      withHeader("title", (a) => ({ ...a, type: "Text" })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a renamed attribute",
      base,
      withHeader("title", (a) => ({ ...a, name: "heading" })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "another attribute column",
      base,
      withHeader("title", (a) => ({ ...a, column: "heading" })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      // Поза переліками запису колонку судять лише рівність і перелік читання.
      "another column of an attribute outside the write lists",
      addHeader(extra({ insert: false, update: false })),
      addHeader(extra({ insert: false, update: false, column: "extra2" })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a new enumeration value",
      base,
      withHeader("status", (a) => ({
        ...a,
        enumValues: [...(a.enumValues ?? []), { name: "Held", label: "held" }],
      })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a new pair target",
      base,
      withHeader("subject", (a) => ({
        ...a,
        pair: {
          typeColumn: "subject_type",
          targets: [
            ...(a.pair?.targets ?? []),
            { object: { kind: "Catalog", name: "Area" }, label: "area" },
          ],
        },
      })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "an attribute that became requiredOnPost",
      base,
      withHeader("status", (a) => ({ ...a, requiredOnPost: true })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a renamed section attribute",
      base,
      withSectionAttribute("qty", (a) => ({ ...a, name: "quantity" })),
      incompatible("objects", OBJECT_ID),
    ],
    // ------------------------------------- новий обов'язковий реквізит (І-6)
    [
      "a new required header attribute",
      base,
      addHeader(extra({ required: true })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a new requiredOnPost header attribute",
      base,
      addHeader(extra({ requiredOnPost: true })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a new required attribute of a known section",
      base,
      addSectionAttribute(extra({ required: true })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a new requiredOnPost attribute of a known section",
      base,
      addSectionAttribute(extra({ requiredOnPost: true })),
      incompatible("objects", OBJECT_ID),
    ],
    // ---------------------------------------------------------------- ТЧ
    [
      "a host section missing in the applied catalog",
      base,
      withObject((o) => ({ ...o, tabularSections: [] })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "another section keyName",
      base,
      withSection((s) => ({ ...s, keyName: "line" })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a host section constraint missing in the applied catalog",
      withSection((s) => ({
        ...s,
        constraints: [
          ...s.constraints,
          { name: "task_lines_qty_check", kind: "check", columns: ["qty"] },
        ],
      })),
      base,
      incompatible("objects", OBJECT_ID),
    ],
    // ---------------------------------------------------------- обмеження
    [
      "a host constraint missing in the applied catalog",
      base,
      withObject((o) => ({
        ...o,
        constraints: [{ name: "task_pk", kind: "primaryKey", columns: ["id"] }],
      })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "a host constraint with another record",
      base,
      withObject((o) => ({
        ...o,
        constraints: [
          { name: "task_pkey", kind: "primaryKey", columns: ["org_id", "id"] },
        ],
      })),
      incompatible("objects", OBJECT_ID),
    ],
    // ---------------------------------------------- решта полів об'єкта
    [
      "a renamed object",
      base,
      withObject((o) => ({ ...o, name: "Job" })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "another object keyName",
      base,
      withObject((o) => ({ ...o, keyName: "id" })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "numbering only in the applied object",
      base,
      withObject((o) => ({ ...o, numbering: { attribute: "title" } })),
      incompatible("objects", OBJECT_ID),
    ],
    [
      "another command function",
      base,
      withObject((o) => ({
        ...o,
        operations: {
          ...o.operations,
          update: {
            function: { schema: "public", name: "task_update" },
            context: "write",
          },
        },
      })),
      incompatible("objects", OBJECT_ID),
    ],
  ])("%s is incompatible", (_, host, applied, expected) => {
    expect(judgeCatalogCompatibility(host, applied)).toEqual(expected)
  })

  // Розширення, яке старий хост переживає, і мітки, яких T3 не кладе в SQL.
  it.each<[string, RuntimeCatalog, RuntimeCatalog]>([
    ["another snapshotHash", base, runtimeCatalog({ snapshotHash: "hash-2" })],
    [
      "another title of a role and of a rights set",
      base,
      runtimeCatalog({
        roles: roles.map((r) => ({ ...r, title: { en: "Manager" } })),
        rightsSets: rightsSets.map((r) => ({ ...r, title: { en: "Sales" } })),
      }),
    ],
    ["a new optional header attribute", base, addHeader(extra())],
    [
      "a new optional attribute of a known section",
      base,
      addSectionAttribute(extra()),
    ],
    [
      "a new section with required attributes",
      base,
      withObject((o) => ({
        ...o,
        tabularSections: [
          ...o.tabularSections,
          { ...o.tabularSections[0]!, id: OTHER_SECTION_ID, name: "notes" },
        ],
      })),
    ],
    [
      "a new object",
      base,
      runtimeCatalog({
        objects: [
          runtimeObject(),
          runtimeObject({ id: OTHER_ID, name: "Job" }),
        ],
      }),
    ],
    [
      "a new role",
      base,
      runtimeCatalog({
        roles: [...roles, { ...roles[0]!, id: OTHER_ID, name: "Clerk" }],
      }),
    ],
    [
      "a new rights set",
      base,
      runtimeCatalog({
        rightsSets: [...rightsSets, { id: OTHER_ID, name: "Purchases" }],
      }),
    ],
    [
      "a new register",
      base,
      runtimeCatalog({
        registers: [...registers, { ...registers[0]!, id: OTHER_ID }],
      }),
    ],
    [
      "a new object constraint",
      base,
      withObject((o) => ({
        ...o,
        constraints: [
          ...o.constraints,
          { name: "task_title_key", kind: "unique", columns: ["title"] },
        ],
      })),
    ],
    [
      "a new section constraint",
      base,
      withSection((s) => ({
        ...s,
        constraints: [
          ...s.constraints,
          { name: "task_lines_qty_check", kind: "check", columns: ["qty"] },
        ],
      })),
    ],
    [
      "a wider header update list",
      base,
      withHeader("org", (a) => ({ ...a, update: true })),
    ],
    [
      "a lazy attribute made eager",
      base,
      withHeader("notes", (a) => {
        const copy = { ...a }
        delete copy.load
        return copy
      }),
    ],
    [
      "an eager attribute made lazy",
      base,
      withHeader("title", (a) => ({ ...a, load: "lazy" })),
    ],
    [
      "other labels of an object, its attribute and its section",
      base,
      withObject((o) => ({
        ...o,
        title: { en: "Task" },
        description: { en: "A task" },
        presentation: { attribute: "title" },
        attributes: mapAttribute(o.attributes, "title", (a) => ({
          ...a,
          title: { en: "Title" },
          description: { en: "The title" },
        })),
        tabularSections: o.tabularSections.map((s) => ({
          ...s,
          title: { en: "Lines" },
        })),
      })),
    ],
  ])("%s is compatible", (_, host, applied) => {
    expect(judgeCatalogCompatibility(host, applied)).toEqual({
      status: "compatible",
    })
  })

  it.each<[string, unknown, unknown]>([
    ["an unparseable host catalog", { format: 1 }, base],
    ["an unparseable applied catalog", base, { ...base, format: 2 }],
    ["an applied catalog that is not an object", base, null],
  ])("%s is incompatible in format", (_, host, applied) => {
    expect(judgeCatalogCompatibility(host, applied)).toEqual(
      incompatible("format")
    )
  })

  it("reports the first incompatibility in the order of the rules table", () => {
    const applied = runtimeCatalog({
      platformVersion: "0.0.1-test",
      provider: "supabase",
      objects: [],
    })
    expect(judgeCatalogCompatibility(base, applied)).toEqual(
      incompatible("platformVersion")
    )
  })
})

// Новий ключ схеми без правила — червоний тест (І-7): типове правило — рівність,
// але кожне поле запису мусить бути назване свідомо.
describe("nested rules cover every schema key", () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["object", runtimeObjectSchema.shape, OBJECT_COMPATIBILITY_RULES],
    ["section", runtimeSectionSchema.shape, SECTION_COMPATIBILITY_RULES],
    ["attribute", runtimeAttributeSchema.shape, ATTRIBUTE_COMPATIBILITY_RULES],
  ])("%s", (_, shape, rules) => {
    const keys = Object.keys(shape)
    expect(keys).toContain("name")
    expect(Object.keys(rules).sort()).toEqual(keys.sort())
  })
})
