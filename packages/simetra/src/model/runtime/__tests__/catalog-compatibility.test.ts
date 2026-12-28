import { describe, expect, it } from "vitest"
import {
  runtimeAttributeSchema,
  runtimeObjectSchema,
  runtimeRegisterSchema,
  runtimeSectionSchema,
  type RuntimeAttribute,
  type RuntimeCatalog,
  type RuntimeObject,
  type RuntimeRegister,
  type RuntimeSection,
} from "../catalog"
import { runtimeReportSchema, type RuntimeReport } from "../catalog-report"
import {
  ATTRIBUTE_COMPATIBILITY_RULES,
  OBJECT_COMPATIBILITY_RULES,
  REGISTER_TABLE_COMPATIBILITY_RULES,
  REGISTER_COMPATIBILITY_RULES,
  REPORT_COMPATIBILITY_RULES,
  SECTION_COMPATIBILITY_RULES,
  VIRTUAL_TABLE_COMPATIBILITY_RULES,
  judgeCatalogCompatibility,
  type CatalogCompatibility,
  type NestedFieldRule,
} from "../catalog-compatibility"
import {
  KERNEL_HASH,
  OBJECT_ID,
  REGISTER_ID,
  RIGHTS_SET_ID,
  ROLE_ID,
  catalogRights,
  runtimeCatalog,
  runtimeObject,
} from "./entries"

const OTHER_ID = "00000000-0000-4000-8000-000000000201"
const OTHER_SECTION_ID = "00000000-0000-4000-8000-000000000202"
const MEMBER_ID = "00000000-0000-4000-8000-000000000203"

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

// Хеш форми читання тут лишається рівним: кожен випадок нижче — або зміна
// поза формою читання (підпис, функція, таблиця рухів), тобто узгоджений
// запис, або випадок одного правила поля, що має червоніти й без хешу.
const withRegister = (change: (r: RuntimeRegister) => RuntimeRegister) =>
  runtimeCatalog({ registers: registers.map(change) })

const withVirtualTable = (
  kind: RuntimeRegister["virtualTables"][number]["kind"],
  change: (
    t: RuntimeRegister["virtualTables"][number]
  ) => RuntimeRegister["virtualTables"][number]
) =>
  withRegister((r) => ({
    ...r,
    virtualTables: r.virtualTables.map((t) =>
      t.kind === kind ? change(t) : t
    ),
  }))

const incompatible = (
  section: keyof RuntimeCatalog,
  id?: string
): CatalogCompatibility =>
  id === undefined
    ? { status: "incompatible", section }
    : { status: "incompatible", section, id }

const crossScopeRef = withHeader("org", (a) => ({
  ...a,
  ref: { ...a.ref!, crossScope: true },
}))

describe("judgeCatalogCompatibility", () => {
  it("passes a catalog against itself", () => {
    expect(judgeCatalogCompatibility(base, base)).toEqual({
      status: "compatible",
    })
  })

  // Перелік запобіжників лише називає об'єкт у відмові: хост без нього чи зі
  // старим переліком відмовляє так само
  it.each([
    ["missing in the host catalog", without("agentGuards"), base],
    ["missing in the applied catalog", base, without("agentGuards")],
    ["another list", base, runtimeCatalog({ agentGuards: [] })],
  ])("agentGuards %s does not matter", (_, host, applied) => {
    expect(judgeCatalogCompatibility(host, applied)).toEqual({
      status: "compatible",
    })
  })

  // Одна несумісна пара на кожен рядок таблиці правил каталогу і кожне правило
  // об'єкта: правило «не судиться» на будь-якому з них робить рядок червоним.
  it.each<[string, RuntimeCatalog, RuntimeCatalog, CatalogCompatibility]>([
    [
      "another platformVersion",
      base,
      runtimeCatalog({ platformVersion: "0.0.1-test" }),
      incompatible("platformVersion"),
    ],
    [
      "another sortLanguage",
      base,
      runtimeCatalog({ sortLanguage: "uk" }),
      incompatible("sortLanguage"),
    ],
    [
      "another timezone",
      base,
      runtimeCatalog({ timezone: "Europe/Kyiv" }),
      incompatible("timezone"),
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
      "a host register with another readHash",
      base,
      withRegister((r) => ({ ...r, readHash: "1".repeat(64) })),
      incompatible("registers", REGISTER_ID),
    ],
    [
      "a host virtual table column missing in the applied catalog",
      base,
      withVirtualTable("balance", (t) => ({
        ...t,
        columns: t.columns.filter((c) => c.column !== "hours"),
      })),
      incompatible("registers", REGISTER_ID),
    ],
    // Регістр судиться як об'єкт (`docs/architecture/registers.md` «Відомі
    // обмеження»): ім'я — рівністю.
    [
      "a renamed register",
      base,
      withRegister((r) => ({ ...r, name: "Balance" })),
      incompatible("registers", REGISTER_ID),
    ],
    [
      "another function of a virtual table with equal columns",
      base,
      withVirtualTable("balance", (t) => ({
        ...t,
        function: { schema: "public", name: "stock_balance_v2" },
      })),
      incompatible("registers", REGISTER_ID),
    ],
    [
      "a host virtual table column with another type",
      base,
      withVirtualTable("balance", (t) => ({
        ...t,
        columns: t.columns.map((c) =>
          c.column === "hours" ? { ...c, pgType: "bigint" } : c
        ),
      })),
      incompatible("registers", REGISTER_ID),
    ],
    [
      "a host virtual table kind missing in the applied catalog",
      base,
      withRegister((r) => ({
        ...r,
        virtualTables: r.virtualTables.filter((t) => t.kind !== "turnovers"),
      })),
      incompatible("registers", REGISTER_ID),
    ],
    // Нова колонка чи ВТ застосованого несумісна і без зміни `readHash`:
    // `fields` у хеш не входять, тож кожне правило має власний випадок, а не
    // лише спільний з хешем.
    [
      "an applied virtual table column the host does not have",
      base,
      withVirtualTable("balance", (t) => ({
        ...t,
        columns: [...t.columns, extra({ insert: false, update: false })],
      })),
      incompatible("registers", REGISTER_ID),
    ],
    [
      "an applied virtual table the host does not have",
      base,
      withRegister((r) => ({
        ...r,
        virtualTables: [
          ...r.virtualTables,
          {
            ...r.virtualTables[0]!,
            kind: "balanceAndTurnovers",
            function: { schema: "public", name: "stock_balance_and_turnovers" },
          },
        ],
      })),
      incompatible("registers", REGISTER_ID),
    ],
    [
      "an applied register field the host does not have",
      base,
      withRegister((r) => ({
        ...r,
        fields: [
          ...r.fields,
          { ...extra({ insert: false, update: false }), role: "attribute" },
        ],
      })),
      incompatible("registers", REGISTER_ID),
    ],
    [
      "a host object missing in the applied catalog",
      base,
      runtimeCatalog({ objects: [] }),
      incompatible("objects", OBJECT_ID),
    ],
    // ------------------------------------------- контракт об'єкта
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
      "a new requiredForItem header attribute",
      base,
      addHeader(extra({ requiredForItem: true })),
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
    // `ref` порівнюється цілим: позначка — частина FK, а не підпис.
    [
      "crossScope only in the applied ref",
      base,
      crossScopeRef,
      incompatible("objects", OBJECT_ID),
    ],
    [
      "crossScope only in the host ref",
      crossScopeRef,
      base,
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
    // Підписи колонок регістра в SQL не йдуть і в `readHash` не входять:
    // зміна лише підпису — узгоджений запис, сумісний, як підпис реквізиту.
    [
      "a register field with another label",
      base,
      withRegister((r) => ({
        ...r,
        fields: r.fields.map((f) => ({ ...f, title: { en: "Hours" } })),
      })),
    ],
    [
      "a movements column with another label",
      base,
      withRegister((r) => ({
        ...r,
        movements: {
          ...r.movements!,
          columns: r.movements!.columns.map((c) => ({
            ...c,
            description: { en: "Spent hours" },
          })),
        },
      })),
    ],
    [
      "a virtual table column with another label",
      base,
      withVirtualTable("balance", (t) => ({
        ...t,
        columns: t.columns.map((c) => ({ ...c, title: { en: "Balance" } })),
      })),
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
    [
      "other search fields of an object",
      base,
      withObject((o) => ({
        ...o,
        search: { fields: ["title"], mode: "contains" },
      })),
    ],
    [
      "another title of an enumeration value",
      base,
      withHeader("status", (a) => ({
        ...a,
        enumValues: a.enumValues!.map((v) => ({ ...v, title: { en: "New" } })),
      })),
    ],
    [
      "another tone of an enumeration value",
      base,
      withHeader("status", (a) => ({
        ...a,
        enumValues: a.enumValues!.map((v) => ({ ...v, tone: "danger" })),
      })),
    ],
    [
      "another identifier mark of an attribute",
      base,
      withHeader("title", (a) => ({ ...a, identifier: true })),
    ],
    [
      "another total mark of a section attribute",
      base,
      withSectionAttribute("qty", (a) => ({ ...a, total: true })),
    ],
    [
      "another id of an attribute",
      base,
      withHeader("title", (a) => ({ ...a, id: OTHER_ID })),
    ],
    [
      "another service mark of an attribute",
      base,
      withHeader("title", (a) => ({ ...a, service: true })),
    ],
    [
      "another saveMode of an object (T3 does not put it into SQL)",
      base,
      withObject((o) => ({
        ...o,
        saveMode: o.saveMode === "autosave" ? "explicit" : "autosave",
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
      objects: [],
    })
    expect(judgeCatalogCompatibility(base, applied)).toEqual(
      incompatible("platformVersion")
    )
  })

  // Операції ключів (спека ключів §5.3) — поля `operations`, тож їх судить
  // наявне правило `equal` без нового коду судді. Об'єкт — форми
  // «Користувачів» (без скоупу): інакше схема відхилила б бік, і суддя
  // відповів би `format`, а не `objects`.
  describe("principal key operations", () => {
    const keyTarget = (name: string) => ({
      function: { schema: "simetra", name },
      context: "administerRights",
    })
    const users = (
      operations: Partial<RuntimeObject["operations"]> = {
        issuePrincipalKey: keyTarget("principal_key_put"),
        revokePrincipalKey: keyTarget("principal_key_revoke"),
      }
    ) =>
      withObject((o) => ({
        ...o,
        scopeColumn: undefined,
        operations: { ...o.operations, ...operations },
      }))
    const plain = withObject((o) => ({ ...o, scopeColumn: undefined }))

    it("passes the same key operations", () => {
      expect(judgeCatalogCompatibility(users(), users())).toEqual({
        status: "compatible",
      })
    })

    it.each<[string, RuntimeCatalog, RuntimeCatalog]>([
      ["the host has them, the applied catalog does not", users(), plain],
      ["only the applied catalog has them", plain, users()],
      [
        "another revoke function",
        users(),
        users({
          issuePrincipalKey: keyTarget("principal_key_put"),
          revokePrincipalKey: keyTarget("principal_key_drop"),
        }),
      ],
    ])("%s is incompatible", (_, host, applied) => {
      expect(judgeCatalogCompatibility(host, applied)).toEqual(
        incompatible("objects", OBJECT_ID)
      )
    })
  })
})

// Новий ключ схеми без правила — червоний тест (І-7): типове правило — рівність,
// але кожне поле запису мусить бути назване свідомо.
describe("nested rules cover every schema key", () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["object", runtimeObjectSchema.shape, OBJECT_COMPATIBILITY_RULES],
    ["section", runtimeSectionSchema.shape, SECTION_COMPATIBILITY_RULES],
    ["attribute", runtimeAttributeSchema.shape, ATTRIBUTE_COMPATIBILITY_RULES],
    ["register", runtimeRegisterSchema.shape, REGISTER_COMPATIBILITY_RULES],
    ["report", runtimeReportSchema.shape, REPORT_COMPATIBILITY_RULES],
    [
      "movements",
      runtimeRegisterSchema.shape.movements.unwrap().shape,
      REGISTER_TABLE_COMPATIBILITY_RULES,
    ],
    [
      "virtual table",
      runtimeRegisterSchema.shape.virtualTables.element.shape,
      VIRTUAL_TABLE_COMPATIBILITY_RULES,
    ],
  ])("%s", (_, shape, rules) => {
    const keys = Object.keys(shape)
    expect(keys).toContain(
      rules === VIRTUAL_TABLE_COMPATIBILITY_RULES
        ? "kind"
        : rules === REGISTER_TABLE_COMPATIBILITY_RULES
          ? "table"
          : "name"
    )
    expect(Object.keys(rules).sort()).toEqual(keys.sort())
  })
})

type EqualKeys<R> = {
  [K in keyof R]: R[K] extends "equal" ? K : never
}[keyof R]

// Ключі з правилом «рівність» беруться з самих таблиць правил: новий такий
// ключ без зміни нижче — помилка typecheck, а не непокрите правило. Випадки
// перебирають ключі змін, не правил: правило, замінене на «не судиться», не
// мусить вибути з перебору разом зі своїм випадком.
const equalKeys = <R extends Record<string, NestedFieldRule>>(rules: R) =>
  Object.keys(rules).filter((key) => rules[key] === "equal") as EqualKeys<R>[]

const keysOf = <T extends object>(changes: T) =>
  Object.keys(changes) as (keyof T)[]

const headers = runtimeObject().attributes
const lines = runtimeObject().tabularSections[0]!.attributes

// Друге значення кожного поля, яке схема приймає: зміна лише цього поля
// застосованого боку мусить дати несумісність.
const OBJECT_CHANGES: {
  [K in EqualKeys<typeof OBJECT_COMPATIBILITY_RULES>]: Partial<RuntimeObject>
} = {
  id: { id: OTHER_ID },
  name: { name: "Job" },
  kind: { kind: "Document" },
  kindLabel: { kindLabel: "job" },
  table: { table: { schema: "public", name: "job" } },
  // Колонку ключа чи версії судять і переліки читання контракту: старе ім'я
  // лишається колонкою нового необов'язкового реквізиту, тож переліки
  // хоста покриті й зміну ловить лише рівність поля.
  key: { key: "uid", attributes: [...headers, extra({ column: "id" })] },
  keyName: { keyName: "id" },
  versionColumn: {
    versionColumn: "row_version",
    attributes: [...headers, extra({ column: "version" })],
  },
  versionName: { versionName: "rowVersion" },
  scopeKindId: { scopeKindId: OTHER_ID },
  scopeColumn: { scopeColumn: "tenant_id" },
  // `creatorMembership` і `rootCreate` схема зв'язує з
  // `operations.create.root`, тож їхня зміна завжди змінює й `operations`.
  creatorMembership: {
    creatorMembership: MEMBER_ID,
    rootCreate: true,
    operations: {
      create: {
        function: { schema: "public", name: "task_save" },
        context: "write",
        root: { membership: MEMBER_ID },
      },
    },
  },
  rootCreate: {
    rootCreate: true,
    operations: {
      create: {
        function: { schema: "public", name: "task_save" },
        context: "write",
        root: {},
      },
    },
  },
  signal: { signal: false },
  publicRead: { publicRead: "anon" },
  publicReadPublished: { publicReadPublished: "anon" },
  storage: { storage: { maxBytes: 1024, mediaTypes: ["image/png"] } },
  rights: { rights: catalogRights() },
  membership: { membership: { userColumn: "user_id" } },
  numbering: { numbering: { attribute: "title" } },
  role: { role: "users" },
  documentBody: { documentBody: { attribute: "title" } },
  admit: { admit: { schema: "public", name: "other_admit" } },
  lock: { lock: { schema: "public", name: "other_lock" } },
  lockActions: { lockActions: ["update", "post"] },
  // `update` лишається: без нього схема відхилила б `lock`, і зміну побачило б
  // уже правило `lock`.
  operations: {
    operations: {
      update: {
        function: { schema: "public", name: "task_save" },
        context: "write",
      },
    },
  },
}

const SECTION_CHANGES: {
  [K in EqualKeys<typeof SECTION_COMPATIBILITY_RULES>]: Partial<RuntimeSection>
} = {
  id: { id: OTHER_SECTION_ID },
  name: { name: "notes" },
  table: { table: { schema: "public", name: "task_notes" } },
  // Як у колонок об'єкта: стара колонка лишається в новому реквізиті ТЧ.
  key: { key: "uid", attributes: [...lines, extra({ column: "id" })] },
  keyName: { keyName: "line" },
  parent: {
    parent: "owner_id",
    attributes: [...lines, extra({ column: "parent_id" })],
  },
  parentName: { parentName: "owner" },
  lineNumber: {
    lineNumber: "line_no",
    attributes: [...lines, extra({ column: "line_number" })],
  },
  lineNumberName: { lineNumberName: "lineNo" },
  // Схема вимагає, щоб `parentConstraint` називав FK розділу: новий FK у
  // застосованому — розширення, яке суддя сам по собі пропускає.
  parentConstraint: {
    parentConstraint: "task_lines_owner_fkey",
    constraints: [
      ...runtimeObject().tabularSections[0]!.constraints,
      {
        name: "task_lines_owner_fkey",
        kind: "foreignKey",
        columns: ["parent_id"],
        references: ["id"],
      },
    ],
  },
}

// Реквізит, що лишається необов'язковим, тож зміна `required` — це
// «наявний необов'язковий став обов'язковим».
const ATTRIBUTE_CHANGES: {
  [
    K in EqualKeys<typeof ATTRIBUTE_COMPATIBILITY_RULES>
  ]: Partial<RuntimeAttribute>
} = {
  name: { name: "renamed" },
  column: { column: "renamed" },
  type: { type: "Text" },
  array: { array: true },
  required: { required: true },
  notNull: { notNull: true },
  maxLength: { maxLength: 50 },
  precision: { precision: 10 },
  scale: { scale: 2 },
  generated: { generated: true },
  copy: { copy: true },
  pair: {
    pair: {
      typeColumn: "renamed_type",
      targets: [
        { object: { kind: "Catalog", name: "Project" }, label: "project" },
      ],
    },
  },
  ref: { ref: { object: OTHER_ID, constraint: "task_other_fkey" } },
  maxBytes: { maxBytes: 1024 },
  defaultValue: { defaultValue: "draft" },
  requiredOnPost: { requiredOnPost: true },
  requiredForItem: { requiredForItem: true },
  blankIsEmpty: { blankIsEmpty: true },
  notNullForItem: { notNullForItem: true },
  autotime: { autotime: true },
  pgType: { pgType: "character varying(20)" },
  castType: { castType: "character varying" },
  search: { search: "renamed_search" },
}

type VirtualTable = RuntimeRegister["virtualTables"][number]

// Регістр із записом: три поля йдуть разом (`runtimeCatalogSchema`), тож кожне
// судиться поверх повного запису.
const FUNCTION = { schema: "public", name: "stock_write" }
const WRITE = {
  operations: {
    write: { function: FUNCTION, key: registers[0]!.movements!.key },
  },
  kernelHash: KERNEL_HASH,
  constraints: [
    { name: "stock_key", kind: "unique", columns: ["recorder_id"] },
  ],
} satisfies Partial<RuntimeRegister>
const asRecords = ({ movements, ...r }: RuntimeRegister): RuntimeRegister => ({
  ...r,
  records: movements!,
  virtualTables: [],
})
const asWritable = (r: RuntimeRegister): RuntimeRegister => ({
  ...asRecords(r),
  ...WRITE,
})

const REGISTER_CHANGES: {
  [
    K in EqualKeys<typeof REGISTER_COMPATIBILITY_RULES>
  ]: Partial<RuntimeRegister>
} = {
  id: { id: OTHER_ID },
  kind: { kind: "InformationRegister" },
  name: { name: "Balance" },
  kindLabel: { kindLabel: "balance" },
  registerType: { registerType: "Turnover" },
  scopeKind: { scopeKind: OTHER_ID },
  readHash: { readHash: "1".repeat(64) },
  signal: { signal: false },
  publicRead: { publicRead: "anon" },
  rights: { rights: catalogRights() },
  operations: {
    operations: {
      write: {
        ...WRITE.operations.write,
        function: { ...FUNCTION, name: "w2" },
      },
    },
  },
  kernelHash: { kernelHash: "1".repeat(64) },
}

const MOVEMENTS_CHANGES: {
  [K in EqualKeys<typeof REGISTER_TABLE_COMPATIBILITY_RULES>]: Partial<
    NonNullable<RuntimeRegister["movements"]>
  >
} = {
  // Серверна таблиця рухів — частина запису: інше джерело `movements`.
  table: { table: { schema: "public", name: "stock_v2" } },
  key: { key: ["recorder_type", "recorder_id"] },
}

// Зміна віртуальної таблиці `balance`; `kind` — інша таблиця, тож `balance`
// хоста в застосованому немає.
const VIRTUAL_TABLE_CHANGES: {
  [
    K in EqualKeys<typeof VIRTUAL_TABLE_COMPATIBILITY_RULES>
  ]: Partial<VirtualTable>
} = {
  kind: { kind: "balanceAndTurnovers" },
  function: { function: { schema: "public", name: "stock_balance_v2" } },
  rows: { rows: { schema: "public", name: "stock_balance_rows" } },
  parameters: { parameters: [] },
  key: { key: [] },
}

const REPORT_ID = "00000000-0000-4000-8000-000000000301"
const REPORT_SOURCE_ID = "00000000-0000-4000-8000-000000000302"

const report: RuntimeReport = {
  id: REPORT_ID,
  name: "StockFlow",
  kindLabel: "stock_flow",
  quickSettings: "panel",
  sources: [
    {
      id: REPORT_SOURCE_ID,
      name: "stock",
      register: REGISTER_ID,
      virtualTable: "balanceAndTurnovers",
      resources: [
        {
          resource: OTHER_ID,
          balance: "qty",
          receipt: "qty_receipt",
          expense: "qty_expense",
        },
      ],
    },
  ],
  fields: [],
  measures: [],
  variants: [],
  readHash: "0".repeat(64),
}

const withReports = (...reports: RuntimeReport[]) => runtimeCatalog({ reports })

const REPORT_CHANGES: {
  [K in EqualKeys<typeof REPORT_COMPATIBILITY_RULES>]: Partial<RuntimeReport>
} = {
  id: { id: OTHER_ID },
  name: { name: "Flow" },
  kindLabel: { kindLabel: "flow" },
  scopeKind: { scopeKind: OTHER_ID },
  sources: { sources: [{ ...report.sources[0]!, publicRead: true }] },
}

describe("reports section", () => {
  const compatible = { status: "compatible" }

  it.each<[string, RuntimeCatalog, RuntimeCatalog]>([
    ["the same report", withReports(report), withReports(report)],
    ["a report added by the database", base, withReports(report)],
    [
      "titles and variants the database does not know",
      withReports(report),
      withReports({
        ...report,
        title: { en: "Flow" },
        quickSettings: "strip",
        variants: [
          {
            id: OTHER_ID,
            name: "main",
            period: { named: "today" },
            parts: [{ rows: [{ groups: [] }] }],
            measures: [OTHER_ID],
            screen: [],
            view: { palette: "blue", layout: "steps", total: "bottom" },
            format: [],
          },
        ],
      }),
    ],
    [
      "a changed declaration the database does not hold",
      withReports(report),
      withReports({
        ...report,
        readHash: "1".repeat(64),
        fields: [
          {
            id: OTHER_ID,
            name: "item",
            from: [
              { source: REPORT_SOURCE_ID, attribute: "item", column: "item" },
            ],
          },
        ],
        measures: [
          {
            id: OTHER_ID,
            name: "twice",
            formula: { type: "number", value: "2" },
          },
        ],
      }),
    ],
  ])("passes %s", (_, host, applied) => {
    expect(judgeCatalogCompatibility(host, applied)).toEqual(compatible)
  })

  it("refuses a report the applied catalog no longer has", () => {
    expect(judgeCatalogCompatibility(withReports(report), base)).toEqual(
      incompatible("reports", REPORT_ID)
    )
  })

  it.each(keysOf(REPORT_CHANGES))("refuses another %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        withReports(report),
        withReports({ ...report, ...REPORT_CHANGES[key] })
      )
    ).toEqual(incompatible("reports", REPORT_ID))
  })
})

// Кожне правило «рівність» закріплене випадком: правило «не судиться» на будь-
// якому ключі робить його випадок зеленим, тобто тест червоним.
describe("every equal rule judges its field", () => {
  const optional = (name: string) => {
    const header = runtimeObject().attributes.find((a) => a.name === name)
    const line = runtimeObject().tabularSections[0]!.attributes.find(
      (a) => a.name === name
    )
    return header ?? line
  }

  it.each<[string, Record<string, NestedFieldRule>, object]>([
    ["object", OBJECT_COMPATIBILITY_RULES, OBJECT_CHANGES],
    ["section", SECTION_COMPATIBILITY_RULES, SECTION_CHANGES],
    ["attribute", ATTRIBUTE_COMPATIBILITY_RULES, ATTRIBUTE_CHANGES],
    ["register", REGISTER_COMPATIBILITY_RULES, REGISTER_CHANGES],
    ["report", REPORT_COMPATIBILITY_RULES, REPORT_CHANGES],
    ["movements", REGISTER_TABLE_COMPATIBILITY_RULES, MOVEMENTS_CHANGES],
    ["virtual table", VIRTUAL_TABLE_COMPATIBILITY_RULES, VIRTUAL_TABLE_CHANGES],
  ])("every equal %s key has a change", (_, rules, changes) => {
    expect(Object.keys(changes)).toEqual(
      expect.arrayContaining(equalKeys(rules))
    )
  })

  it("another attribute column, the old one kept by a new attribute", () => {
    expect(
      judgeCatalogCompatibility(
        base,
        withObject((o) => ({
          ...o,
          attributes: [
            ...mapAttribute(o.attributes, "status", (a) => ({
              ...a,
              column: "status2",
            })),
            extra({ column: "status" }),
          ],
        }))
      )
    ).toEqual(incompatible("objects", OBJECT_ID))
  })

  // Новий хост на старій базі почав би «Провести» із замка, якого вона не має.
  // Каталог бази попередньої версії переліку не має взагалі.
  it.each([
    [["update"] as const, incompatible("objects", OBJECT_ID)],
    [undefined, incompatible("format")],
  ])(
    "a database whose lock takes %j does not fit a host that locks a post",
    (applied, verdict) => {
      const locking = (
        lockActions: readonly ("update" | "post")[] | undefined
      ) =>
        withObject((o) => ({
          ...o,
          lockActions: lockActions === undefined ? undefined : [...lockActions],
        }))
      const host = locking(["update", "post"])
      expect(judgeCatalogCompatibility(host, locking(applied))).toEqual(verdict)
      expect(
        judgeCatalogCompatibility(host, locking(["update", "post"]))
      ).toEqual({ status: "compatible" })
    }
  )

  it.each(["filledByHandler", "filledByDefault"] as const)(
    "%s of an attribute is not judged",
    (fact) => {
      const filled = withObject((o) => ({
        ...o,
        attributes: o.attributes.map((a) => ({ ...a, [fact]: true as const })),
      }))
      expect(judgeCatalogCompatibility(filled, base)).toEqual({
        status: "compatible",
      })
    }
  )

  it("the fixtures change optional attributes", () => {
    expect(optional("status")?.required).toBe(false)
    expect(optional("comment")?.required).toBe(false)
  })

  // Довідник членства в обох боках: на нього вказує `creatorMembership`.
  const member = runtimeObject({
    id: MEMBER_ID,
    name: "Member",
    membership: { userColumn: "user_id" },
  })

  it.each(keysOf(OBJECT_CHANGES))("object %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        runtimeCatalog({ objects: [runtimeObject(), member] }),
        runtimeCatalog({
          objects: [runtimeObject(OBJECT_CHANGES[key]), member],
        })
      )
    ).toEqual(incompatible("objects", OBJECT_ID))
  })

  it.each(keysOf(SECTION_CHANGES))("section %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        base,
        withSection((s) => ({ ...s, ...SECTION_CHANGES[key] }))
      )
    ).toEqual(incompatible("objects", OBJECT_ID))
  })

  it.each(keysOf(REGISTER_CHANGES))("register %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        withRegister(asWritable),
        withRegister((r) => ({ ...asWritable(r), ...REGISTER_CHANGES[key] }))
      )
    ).toEqual(incompatible("registers", REGISTER_ID))
  })

  // Обмеження — як в об'єкта: хост потребує своїх, нове йому не заважає.
  it("register constraints: the host's are needed, a new one is allowed", () => {
    const own = withRegister(asWritable)
    const more = withRegister((r) => ({
      ...asWritable(r),
      constraints: [
        ...WRITE.constraints,
        { name: "stock_rate_check", kind: "check", columns: ["hours"] },
      ],
    }))
    expect(judgeCatalogCompatibility(own, more)).toEqual({
      status: "compatible",
    })
    expect(judgeCatalogCompatibility(more, own)).toEqual(
      incompatible("registers", REGISTER_ID)
    )
  })

  it("a register that gained or lost its write is incompatible", () => {
    const written = withRegister(asWritable)
    const read = withRegister(asRecords)
    for (const [host, applied] of [
      [written, read],
      [read, written],
    ] as const)
      expect(judgeCatalogCompatibility(host, applied)).toEqual(
        incompatible("registers", REGISTER_ID)
      )
  })

  it.each(keysOf(MOVEMENTS_CHANGES))("movements %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        base,
        withRegister((r) => ({
          ...r,
          movements: { ...r.movements!, ...MOVEMENTS_CHANGES[key] },
        }))
      )
    ).toEqual(incompatible("registers", REGISTER_ID))
  })

  // Записи й рухи судить одне правило: решта запису тут рівна, тож різницю
  // бачить лише воно.
  const asMovements = (r: RuntimeRegister): RuntimeRegister => ({
    ...r,
    virtualTables: [],
  })

  it.each<[string, typeof asRecords, typeof asRecords]>([
    ["records against movements", asRecords, asMovements],
    ["movements against records", asMovements, asRecords],
  ])("register %s", (_, host, applied) => {
    expect(
      judgeCatalogCompatibility(withRegister(host), withRegister(applied))
    ).toEqual(incompatible("registers", REGISTER_ID))
  })

  it("the same records are compatible", () => {
    expect(
      judgeCatalogCompatibility(
        withRegister(asRecords),
        withRegister(asRecords)
      )
    ).toEqual({ status: "compatible" })
  })

  it.each(keysOf(MOVEMENTS_CHANGES))("records %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        withRegister(asRecords),
        withRegister((r) => {
          const applied = asRecords(r)
          return {
            ...applied,
            records: { ...applied.records!, ...MOVEMENTS_CHANGES[key] },
          }
        })
      )
    ).toEqual(incompatible("registers", REGISTER_ID))
  })

  // Поля регістра й колонки рухів — тим самим зіставленням, що й колонки
  // віртуальної таблиці: кожне правило реквізиту судить своє поле.
  it.each(keysOf(ATTRIBUTE_CHANGES))("register field %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        base,
        withRegister((r) => ({
          ...r,
          fields: r.fields.map((f) =>
            key === "required"
              ? { ...f, required: !f.required }
              : { ...f, ...ATTRIBUTE_CHANGES[key] }
          ),
        }))
      )
    ).toEqual(incompatible("registers", REGISTER_ID))
  })

  it.each(keysOf(ATTRIBUTE_CHANGES))("movements column %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        base,
        withRegister((r) => ({
          ...r,
          movements: {
            ...r.movements!,
            columns: r.movements!.columns.map((c) =>
              c.column !== "hours"
                ? c
                : key === "required"
                  ? { ...c, required: !c.required }
                  : { ...c, ...ATTRIBUTE_CHANGES[key] }
            ),
          },
        }))
      )
    ).toEqual(incompatible("registers", REGISTER_ID))
  })

  it.each(keysOf(VIRTUAL_TABLE_CHANGES))("virtual table %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        base,
        withVirtualTable("balance", (t) => ({
          ...t,
          ...VIRTUAL_TABLE_CHANGES[key],
        }))
      )
    ).toEqual(incompatible("registers", REGISTER_ID))
  })

  it.each(keysOf(ATTRIBUTE_CHANGES))("virtual table column %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        base,
        withVirtualTable("balance", (t) => ({
          ...t,
          // Колонка `hours` фікстури обов'язкова: зміна `required` — зняти.
          columns: t.columns.map((c) =>
            c.column !== "hours"
              ? c
              : key === "required"
                ? { ...c, required: !c.required }
                : { ...c, ...ATTRIBUTE_CHANGES[key] }
          ),
        }))
      )
    ).toEqual(incompatible("registers", REGISTER_ID))
  })

  it.each(keysOf(ATTRIBUTE_CHANGES))("header attribute %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        base,
        withHeader("status", (a) => ({ ...a, ...ATTRIBUTE_CHANGES[key] }))
      )
    ).toEqual(incompatible("objects", OBJECT_ID))
  })

  it.each(keysOf(ATTRIBUTE_CHANGES))("section attribute %s", (key) => {
    expect(
      judgeCatalogCompatibility(
        base,
        withSectionAttribute("comment", (a) => ({
          ...a,
          ...ATTRIBUTE_CHANGES[key],
        }))
      )
    ).toEqual(incompatible("objects", OBJECT_ID))
  })
})
