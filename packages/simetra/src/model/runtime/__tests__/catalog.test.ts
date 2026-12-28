import { describe, expect, expectTypeOf, it } from "vitest"
import {
  catalogEntrySchema,
  operationFactsOf,
  runtimeCatalogSchema,
  runtimeObjectSchema,
  runtimeSectionSchema,
  type CatalogEntry,
  type RuntimeObject,
} from "../catalog"
import { clientCatalogSchema } from "../client-catalog"
import { standardElementId } from "../../schemas/element-id"
import {
  KERNEL_HASH,
  MEMBERSHIP_ID,
  OBJECT_ID,
  ORGANIZATION_ID,
  catalogEntry,
  catalogEntryRecords,
  catalogEntryRegister,
  catalogEntrySection,
  catalogRights,
  runtimeCatalog,
  runtimeObject,
  runtimeRegister,
} from "./entries"

describe("catalog entries", () => {
  const entry = runtimeObject()
  const [section] = entry.tabularSections
  // id ТЧ — її ідентичність у формі передачі: ім'я ТЧ
  // змінне; стандартна ТЧ має синтетичний id елемента.
  it.each([
    ["a runtime entry", runtimeObjectSchema, entry, true],
    ["a shared entry", catalogEntrySchema, catalogEntry(), true],
    [
      "a runtime section without id",
      runtimeObjectSchema,
      { ...entry, tabularSections: [{ ...section, id: undefined }] },
      false,
    ],
    [
      "a standard section with a synthetic id",
      runtimeObjectSchema,
      {
        ...entry,
        tabularSections: [
          {
            ...section,
            id: standardElementId(OBJECT_ID, { logicalName: "delta" }),
          },
        ],
      },
      true,
    ],
    [
      "a runtime section with a non-element id",
      runtimeObjectSchema,
      { ...entry, tabularSections: [{ ...section, id: "lines" }] },
      false,
    ],
    [
      "a shared section with a non-element id",
      catalogEntrySchema,
      catalogEntry({ tabularSections: [catalogEntrySection({ id: "lines" })] }),
      false,
    ],
    [
      "a runtime object with a non-UUID id",
      runtimeObjectSchema,
      { ...entry, id: "Task" },
      false,
    ],
    [
      "a shared object with a non-UUID id",
      catalogEntrySchema,
      catalogEntry({ id: "Task" }),
      false,
    ],
    // Спільна частина не несе розширень рантайму: строгий об'єкт їх відхиляє.
    [
      "a shared entry with runtime constraints",
      catalogEntrySchema,
      { ...catalogEntry(), constraints: [] },
      false,
    ],
    [
      "a kernelHash not in lowercase hex",
      catalogEntrySchema,
      catalogEntry({ kernelHash: "A".repeat(64) }),
      false,
    ],
    [
      "a document body named by an attribute of the entry",
      runtimeObjectSchema,
      { ...entry, documentBody: { attribute: entry.attributes[0]!.name } },
      true,
    ],
    // Інакше тіло лишилось би без суду на записі.
    [
      "a document body named by no attribute",
      runtimeObjectSchema,
      { ...entry, documentBody: { attribute: "nope" } },
      false,
    ],
  ])("%s", (_, schema, input, ok) => {
    expect(schema.safeParse(input).success).toBe(ok)
  })

  it("a runtime entry is a shared entry", () => {
    expectTypeOf<RuntimeObject>().toExtend<CatalogEntry>()
  })
})

// Контракт прав запису (`docs/architecture/client-data.md` «Кеш прав клієнта»): форма сувора, носій — реквізит чи
// ключ, власник — користувач чи учасник виду.
describe("catalogEntrySchema: rights", () => {
  const DIMENSION = "00000000-0000-4000-8000-000000000201"
  const CONTAINER = "00000000-0000-4000-8000-000000000202"
  const full = catalogRights({
    actions: [
      {
        action: "update",
        extents: [
          { form: "any" },
          { form: "own" },
          { form: "dimension", dimensionId: DIMENSION },
        ],
      },
    ],
    ownership: [
      { carrier: { attribute: "assignee" }, owner: { scopeKind: "org" } },
      { carrier: { key: true }, owner: { users: true } },
    ],
    access: [
      {
        dimensionId: DIMENSION,
        carrier: { attribute: "region" },
        fresh: true,
        subject: { users: true },
      },
      { dimensionId: DIMENSION, carrier: { attribute: "zone" }, fresh: false },
    ],
    binding: { containerId: CONTAINER, carrier: { attribute: "project" } },
    readBoundary: ["tenant", "users"],
    root: { author: { attribute: "createdBy" } },
    scopeSet: "verbatim",
  })
  const withRights = (rights: unknown) => ({ ...catalogEntry(), rights })
  it.each<[string, unknown, boolean]>([
    ["every field", full, true],
    ["a root without an author", { ...full, root: {} }, true],
    [
      "an unscoped object without scopeSet",
      { ...full, scopeSet: undefined },
      true,
    ],
    ["an extra field", { ...full, rightsContract: true }, false],
    ["the old flag instead of the contract", true, false],
    [
      "a carrier with both forms",
      {
        ...full,
        binding: {
          containerId: CONTAINER,
          carrier: { attribute: "a", key: true },
        },
      },
      false,
    ],
    [
      "a key carrier that is not `true`",
      {
        ...full,
        ownership: [{ carrier: { key: false }, owner: { users: true } }],
      },
      false,
    ],
    [
      "an owner by the server membership key",
      {
        ...full,
        ownership: [
          { carrier: { attribute: "a" }, owner: { membership: "org" } },
        ],
      },
      false,
    ],
    [
      "an unknown extent form",
      { ...full, actions: [{ action: "read", extents: [{ form: "all" }] }] },
      false,
    ],
    [
      "a dimension extent without its id",
      {
        ...full,
        actions: [{ action: "read", extents: [{ form: "dimension" }] }],
      },
      false,
    ],
    ["an unknown read boundary", { ...full, readBoundary: ["owner"] }, false],
    ["an unknown scope set", { ...full, scopeSet: "function" }, false],
    [
      "an access mapping without fresh",
      {
        ...full,
        access: [{ dimensionId: DIMENSION, carrier: { attribute: "region" } }],
      },
      false,
    ],
  ])("%s", (_, rights, ok) => {
    expect(catalogEntrySchema.safeParse(withRights(rights)).success).toBe(ok)
  })
})

describe("runtimeObjectSchema: creatorMembership and rootCreate", () => {
  const withRoot = (membership?: string): RuntimeObject => {
    const entry = runtimeObject()
    return {
      ...entry,
      rootCreate: true,
      operations: {
        ...entry.operations,
        create: {
          ...entry.operations!.create!,
          root: membership === undefined ? {} : { membership },
        },
      },
    }
  }
  const OTHER_ID = "00000000-0000-4000-8000-000000000106"

  // Клієнт мапить `creatorMember` за полем спільної частини, ядро перевіряє
  // за `operations`: розбіжність дала б запис не в той довідник членства.
  it.each<[string, RuntimeObject, boolean]>([
    [
      "both name the same membership catalog",
      { ...withRoot(MEMBERSHIP_ID), creatorMembership: MEMBERSHIP_ID },
      true,
    ],
    ["a root without a creator and no field", withRoot(), true],
    [
      "the root names a membership the entry omits",
      withRoot(MEMBERSHIP_ID),
      false,
    ],
    [
      "the entry names a membership the root lacks",
      { ...withRoot(), creatorMembership: MEMBERSHIP_ID },
      false,
    ],
    [
      "a field on a non-root entry",
      runtimeObject({ creatorMembership: MEMBERSHIP_ID }),
      false,
    ],
    [
      "rootCreate on a non-root entry",
      runtimeObject({ rootCreate: true }),
      false,
    ],
    [
      "a root without rootCreate",
      { ...withRoot(), rootCreate: undefined },
      false,
    ],
    [
      "different membership catalogs",
      { ...withRoot(MEMBERSHIP_ID), creatorMembership: OTHER_ID },
      false,
    ],
  ])("%s", (_, input, ok) => {
    expect(runtimeObjectSchema.safeParse(input).success).toBe(ok)
  })
})

describe("runtimeObjectSchema: operationFacts", () => {
  const task = (name: string) => ({ schema: "public", name: `task_${name}` })
  // Факти — літерали: `operationFactsOf` у фікстурі повторила б звірку.
  const FACTS = {
    create: { right: "create" },
    update: { right: "administerRights" },
    unpost: { right: "unpost" },
  }
  const withFacts = (operationFacts: unknown, context = "create") => ({
    ...runtimeObject(),
    operations: {
      create: { function: task("save"), context },
      update: { function: task("save"), context: "administerRights" },
      unpost: {
        function: task("unpost"),
        context: "unpost",
        reopen: { function: task("reopen"), context: "unpost" },
      },
      // Платформна операція фактів не має, а її контекст — не дія прав.
      issueInvitation: { function: task("issue"), context: "anything" },
    },
    operationFacts,
  })
  const pathsOf = (input: unknown) =>
    runtimeObjectSchema.safeParse(input).error?.issues.map((i) => i.path) ?? []

  it.each<[string, unknown]>([
    ["no facts", undefined],
    ["a missing operation", { create: FACTS.create, unpost: FACTS.unpost }],
    [
      "an operation the object does not execute",
      { ...FACTS, delete: { right: "delete" } },
    ],
    ["another right", { ...FACTS, create: { right: "update" } }],
  ])("refuses facts that differ from operations: %s", (_, facts) => {
    expect(pathsOf(withFacts(facts))).toEqual([["operationFacts"]])
  })

  it("accepts the facts of operations", () => {
    expect(pathsOf(withFacts(FACTS))).toEqual([])
  })

  it.each([
    ["with targets", { targets: task("mark_targets") }, true],
    ["without", {}, false],
  ])("subordinates of markDeletion: %s", (_, extra, expected) => {
    const operations = {
      markDeletion: {
        ...{ function: task("mark"), context: "markDeletion" as const },
        ...extra,
      },
    }
    expect(operationFactsOf(operations)).toEqual({
      markDeletion: {
        right: "markDeletion",
        ...(expected ? { subordinates: true } : {}),
      },
    })
  })

  it.each<[string, object, boolean]>([
    ["no lock with an update", { lock: undefined }, false],
    [
      "a lock without an operation that changes a row",
      { operations: { create: { function: task("save"), context: "create" } } },
      false,
    ],
    ...(["markDeletion", "publish", "unpublish"] as const).map(
      (operation): [string, object, boolean] => [
        `a lock with ${operation} alone`,
        {
          operations: {
            [operation]: { function: task("x"), context: operation },
          },
        },
        true,
      ]
    ),
  ])(
    "lock comes exactly with an operation that changes a row: %s",
    (_, change, fits) => {
      const entry = { ...withFacts(undefined), ...change }
      expect(pathsOf(entry).filter(([key]) => key === "lock")).toEqual(
        fits ? [] : [["lock"]]
      )
    }
  )

  it.each<[string, object]>([
    ["a lock without lockActions", { lockActions: undefined }],
    ["lockActions without a lock", { lock: undefined }],
  ])("lockActions comes exactly with lock: %s", (_, change) => {
    const entry = withFacts(undefined)
    const refused = (from: object) =>
      pathsOf(from).filter(([key]) => key === "lockActions")
    expect(refused(entry)).toEqual([])
    expect(refused({ ...entry, ...change })).toEqual([["lockActions"]])
  })

  it("refuses facts without operations", () => {
    expect(
      pathsOf({
        ...withFacts(FACTS),
        operations: undefined,
        lock: undefined,
        lockActions: undefined,
      })
    ).toEqual([["operationFacts"]])
  })

  it("refuses a command context outside the standard actions", () => {
    expect(
      pathsOf(
        withFacts({ ...FACTS, create: { right: "anything" } }, "anything")
      )
    ).toEqual(
      expect.arrayContaining([
        ["operations", "create", "context"],
        ["operationFacts", "create", "right"],
      ])
    )
  })
})

describe("runtimeCatalogSchema", () => {
  it("accepts an object without the operations field", () => {
    // Об'єкт без команд (лише читання) не мусить нести порожній запис.
    const parsed = runtimeCatalogSchema.parse({
      format: 1,
      sortLanguage: "en-US",
      timezone: "UTC",
      platformVersion: "0.0.0-test",
      snapshotHash: "hash-1",
      scopeKinds: false,
      objects: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          name: "Report",
          kind: "Catalog",
          kindLabel: "report",
          table: { schema: "public", name: "report" },
          key: "id",
          keyName: "ref",
          versionColumn: "version",
          versionName: "version",
          kernelHash: KERNEL_HASH,
          signal: true,
          saveMode: "autosave",
          attributes: [],
          tabularSections: [],
          constraints: [],
        },
      ],
    })
    expect(parsed.objects[0]!.operations).toBeUndefined()
  })

  it("rejects an entry without saveMode or with an unknown one", () => {
    expect(catalogEntrySchema.safeParse(catalogEntry()).success).toBe(true)
    const without: Record<string, unknown> = { ...catalogEntry() }
    delete without.saveMode
    expect(catalogEntrySchema.safeParse(without).success).toBe(false)
    expect(
      catalogEntrySchema.safeParse(catalogEntry({ saveMode: "later" as never }))
        .success
    ).toBe(false)
  })

  // Fail-closed: каталог без прапорця не читається як «видів скоупу немає».
  it("rejects a catalog without the scopeKinds flag", () => {
    const without: Record<string, unknown> = { ...runtimeCatalog() }
    delete without.scopeKinds
    expect(runtimeCatalogSchema.safeParse(without).success).toBe(false)
    expect(runtimeCatalogSchema.safeParse(runtimeCatalog()).success).toBe(true)
  })
})

describe("runtimeCatalogSchema: issueInvitation", () => {
  const issue = {
    function: { schema: "public", name: "org_member_invitation_issue" },
    context: "write",
  }
  const member = (withIssue: boolean): RuntimeObject => {
    const entry = runtimeObject({ membership: { userColumn: "user_id" } })
    return withIssue
      ? {
          ...entry,
          operations: { ...entry.operations, issueInvitation: issue },
        }
      : entry
  }
  const catalog = (objects: RuntimeObject[], invitations?: true) => ({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    scopeKinds: false,
    snapshotHash: "hash-1",
    ...(invitations === undefined ? {} : { invitations }),
    objects,
  })

  // Видачу кличе T3 лише на довіднику членства й лише коли каталог каже, що
  // запрошення є: інакше секрет видали б туди, де прийняття вимкнено.
  it.each<[string, RuntimeObject[], true | undefined, boolean]>([
    ["a membership catalog and the flag", [member(true)], true, true],
    ["a membership catalog without the flag", [member(true)], undefined, false],
    [
      "an object without membership facts",
      [
        {
          ...runtimeObject(),
          operations: { ...runtimeObject().operations, issueInvitation: issue },
        },
      ],
      true,
      false,
    ],
    ["the flag and no operation", [member(false)], true, true],
    ["no flag and no operation", [member(false)], undefined, true],
  ])("%s", (_, objects, invitations, ok) => {
    expect(
      runtimeCatalogSchema.safeParse(catalog(objects, invitations)).success
    ).toBe(ok)
  })
})

// Каталог не позначає «Користувачів», тож T0 відсікає лише скоупований об'єкт
// без членства; решту факту дає компілятор.
describe("operations.provisionPrincipal", () => {
  const provision = runtimeObject().operations!.create!
  const withProvision = (extra: Partial<RuntimeObject>): RuntimeObject => ({
    ...runtimeObject(),
    ...extra,
    operations: {
      ...runtimeObject().operations,
      provisionPrincipal: provision,
    },
  })
  const catalogOf = (objects: RuntimeObject[]) => ({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    scopeKinds: false,
    snapshotHash: "hash-1",
    objects,
  })

  it.each<[string, Partial<RuntimeObject>, boolean]>([
    [
      "a membership catalog",
      { membership: { userColumn: "user" }, scopeColumn: "org" },
      true,
    ],
    ["an unscoped object (Users)", { scopeColumn: undefined }, true],
    ["a scoped object without membership", { scopeColumn: "org" }, false],
  ])("%s", (_, extra, ok) => {
    expect(
      runtimeCatalogSchema.safeParse(catalogOf([withProvision(extra)])).success
    ).toBe(ok)
  })
})

// Ключі принципала — лише на «Користувачах» (спека ключів §5.3): на відміну
// від провізії, довідник членства їх не має. Обидві операції — разом.
describe("operations.issuePrincipalKey and revokePrincipalKey", () => {
  const key = runtimeObject().operations!.create!
  const withKeys = (
    extra: Partial<RuntimeObject>,
    keys: { issue?: boolean; revoke?: boolean } = { issue: true, revoke: true }
  ): RuntimeObject => ({
    ...runtimeObject(),
    ...extra,
    operations: {
      ...runtimeObject().operations,
      ...(keys.issue === true ? { issuePrincipalKey: key } : {}),
      ...(keys.revoke === true ? { revokePrincipalKey: key } : {}),
    },
  })
  const catalogOf = (objects: RuntimeObject[]) => ({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    scopeKinds: false,
    snapshotHash: "hash-1",
    objects,
  })
  const users = { scopeColumn: undefined }

  it.each<[string, RuntimeObject, boolean]>([
    ["an unscoped object (Users)", withKeys(users), true],
    [
      "a membership catalog",
      withKeys({ membership: { userColumn: "user" }, scopeColumn: "org" }),
      false,
    ],
    [
      "an unscoped membership catalog",
      withKeys({ membership: { userColumn: "user" }, scopeColumn: undefined }),
      false,
    ],
    ["a scoped object", withKeys({ scopeColumn: "org" }), false],
    ["issue without revoke", withKeys(users, { issue: true }), false],
    ["revoke without issue", withKeys(users, { revoke: true }), false],
  ])("%s", (_, object, ok) => {
    expect(runtimeCatalogSchema.safeParse(catalogOf([object])).success).toBe(ok)
  })
})

describe("runtimeSectionSchema", () => {
  const section = runtimeObject().tabularSections[0]!
  const parentKey = section.constraints[0]!

  // Будівник корелює ТЧ з власником за всіма колонками FK власника: без
  // `references` чи з чужим іменем кореляції не з чого побудувати.
  it.each([
    ["a parent foreign key with its references", true, section],
    ["no parentConstraint", false, { ...section, parentConstraint: undefined }],
    [
      "a parentConstraint naming no constraint",
      false,
      { ...section, parentConstraint: "missing_fkey" },
    ],
    [
      "a parentConstraint naming a unique",
      false,
      {
        ...section,
        constraints: [{ ...parentKey, kind: "unique", references: undefined }],
      },
    ],
    [
      "a parent foreign key without references",
      false,
      { ...section, constraints: [{ ...parentKey, references: undefined }] },
    ],
    [
      "references on a non-foreign-key constraint",
      false,
      {
        ...section,
        constraints: [
          parentKey,
          {
            name: "lines_pkey",
            kind: "primaryKey",
            columns: ["id"],
            references: ["id"],
          },
        ],
      },
    ],
    [
      "references not matching the columns",
      false,
      { ...section, constraints: [{ ...parentKey, references: ["id"] }] },
    ],
  ])("parses %s as %s", (_, ok, input) => {
    expect(runtimeSectionSchema.safeParse(input).success).toBe(ok)
  })
})

// Запис регістра (`docs/architecture/registers.md` «Каталог рантайму»): обидва
// каталоги несуть його; схема перевіряє самоузгодженість (ключі, реєстратор),
// решта — форма.
describe("register entries of the catalogs", () => {
  const doc = {
    ...catalogEntry({ name: "Doc", kind: "Document", kindLabel: "doc" }),
    id: "00000000-0000-4000-8000-000000000301",
  }
  const client = (register: unknown) => ({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    defaultLocale: "en",
    application: { name: "TestApp" },
    snapshotHash: "hash-1",
    registers: [register],
    objects: [doc],
  })
  const runtime = (register: unknown) => ({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    snapshotHash: "hash-1",
    scopeKinds: false,
    registers: [register],
    objects: [
      { ...runtimeObject({ name: "Doc", kind: "Document" }), id: doc.id },
    ],
  })
  const paths = (result: { error?: { issues: { path: PropertyKey[] }[] } }) =>
    result.error?.issues.map((i) => i.path) ?? []

  it("accept the §5.3 example in both catalogs", () => {
    expect(
      clientCatalogSchema.safeParse(client(catalogEntryRegister())).success
    ).toBe(true)
    expect(
      runtimeCatalogSchema.safeParse(runtime(runtimeRegister())).success
    ).toBe(true)
  })

  it("accept an entry with records", () => {
    expect(
      clientCatalogSchema.safeParse(client(catalogEntryRecords())).error
    ).toBeUndefined()
    // Ключ одинака без скоупу порожній.
    const { columns } = catalogEntryRecords().records!
    expect(
      clientCatalogSchema.safeParse(
        client(catalogEntryRecords({ records: { columns, key: [] } }))
      ).error
    ).toBeUndefined()
  })

  const base = catalogEntryRegister()
  const [balance] = base.virtualTables
  it.each<[string, unknown, (string | number)[]]>([
    [
      "a movements key naming no column",
      { ...base, movements: { ...base.movements!, key: ["missing"] } },
      ["registers", 0, "movements", "key"],
    ],
    [
      "both records and movements",
      { ...base, records: base.movements },
      ["registers", 0],
    ],
    [
      "neither records nor movements",
      { ...base, movements: undefined, virtualTables: [] },
      ["registers", 0],
    ],
    [
      "a records key naming no column",
      catalogEntryRecords({
        records: { ...catalogEntryRecords().records!, key: ["missing"] },
      }),
      ["registers", 0, "records", "key"],
    ],
    [
      "a records column of two attributes",
      catalogEntryRecords({
        records: {
          columns: [
            ...catalogEntryRecords().records!.columns,
            catalogEntryRecords().records!.columns[0]!,
          ],
          key: ["org_id"],
        },
      }),
      ["registers", 0, "records", "columns"],
    ],
    [
      "a missing signal",
      { ...base, signal: undefined },
      ["registers", 0, "signal"],
    ],
    [
      "a virtual table key naming no column",
      { ...base, virtualTables: [{ ...balance!, key: ["missing"] }] },
      ["registers", 0, "virtualTables", 0, "key"],
    ],
    // Фізична колонка — одного реквізиту: двічі названа пара дала б ключ
    // нестачі з повтором, і `ctx.reject` відмовив би кожній нестачі.
    [
      "a virtual table column of two attributes",
      {
        ...base,
        virtualTables: [
          { ...balance!, columns: [...balance!.columns, balance!.columns[0]!] },
        ],
      },
      ["registers", 0, "virtualTables", 0, "columns"],
    ],
    [
      "a movements column that is also a pair type column",
      {
        ...base,
        movements: {
          ...base.movements!,
          columns: [
            ...base.movements!.columns,
            {
              ...base.movements!.columns[0]!,
              name: "kind",
              column: "recorder_type",
            },
          ],
        },
      },
      ["registers", 0, "movements", "columns"],
    ],
    [
      "a recorder parameter without a recorder field",
      {
        ...base,
        movements: {
          ...base.movements!,
          columns: base.movements!.columns.filter((c) => c.pair === undefined),
        },
      },
      ["registers", 0, "virtualTables", 0, "parameters"],
    ],
    [
      "a recorder target that is not an object of the catalog",
      {
        ...base,
        movements: {
          ...base.movements!,
          columns: base.movements!.columns.map((c) =>
            c.pair === undefined
              ? c
              : {
                  ...c,
                  pair: {
                    ...c.pair,
                    targets: [
                      {
                        object: { kind: "Document", name: "Gone" },
                        label: "gone",
                      },
                    ],
                  },
                }
          ),
        },
      },
      ["registers", 0, "virtualTables", 0, "parameters"],
    ],
    [
      "an unknown virtual table",
      { ...base, virtualTables: [{ ...balance!, kind: "sliceFirst" }] },
      ["registers", 0, "virtualTables", 0, "kind"],
    ],
    [
      "an unknown field role",
      { ...base, fields: [{ ...base.fields[0]!, role: "key" }] },
      ["registers", 0, "fields", 0, "role"],
    ],
    [
      "a missing readHash",
      { ...base, readHash: undefined },
      ["registers", 0, "readHash"],
    ],
  ])("the client catalog refuses %s at its path", (_name, register, path) => {
    expect(
      paths(clientCatalogSchema.safeParse(client(register)))
    ).toContainEqual(path)
  })

  it("the runtime catalog refuses a virtual table without its function, and a bad key at its path", () => {
    const entry = runtimeRegister()
    const [table] = entry.virtualTables
    expect(
      paths(
        runtimeCatalogSchema.safeParse(
          runtime({
            ...entry,
            virtualTables: [{ ...table!, function: undefined }],
          })
        )
      )
    ).toContainEqual(["registers", 0, "virtualTables", 0, "function"])
    expect(
      paths(
        runtimeCatalogSchema.safeParse(
          runtime({
            ...entry,
            movements: { ...entry.movements!, key: ["missing"] },
          })
        )
      )
    ).toContainEqual(["registers", 0, "movements", "key"])
  })
})

// Клієнт судить про запис за `kernelHash`, а сервер — за `operations`: одне без
// другого дало б форму запису там, де його немає. Обмеження має й підлеглий
// регістр: за ними називають зайнятий ключ.
describe("the write operation of a register entry", () => {
  const { movements, ...rest } = runtimeRegister({ virtualTables: [] })
  const write = {
    ...rest,
    kind: "InformationRegister",
    records: movements!,
    operations: {
      write: {
        function: { schema: "public", name: "stock_write" },
        key: movements!.key,
      },
    },
    kernelHash: KERNEL_HASH,
    constraints: [],
  } as const
  const without = (key: keyof typeof write) => {
    const copy: Record<string, unknown> = { ...write }
    delete copy[key]
    return copy
  }
  const paths = (register: object) =>
    runtimeCatalogSchema
      .safeParse({ ...runtimeCatalog(), registers: [register] })
      .error?.issues.map((i) => i.path) ?? []

  it.each<[string, object, (string | number)[][]]>([
    ["all three", write, []],
    ["no operations", without("operations"), [["registers", 0, "kernelHash"]]],
    ["no kernelHash", without("kernelHash"), [["registers", 0, "kernelHash"]]],
    [
      "no constraints",
      without("constraints"),
      [["registers", 0, "constraints"]],
    ],
    [
      "a key other than that of the records",
      {
        ...write,
        operations: { write: { ...write.operations.write, key: ["org_id"] } },
      },
      [["registers", 0, "operations"]],
    ],
  ])("%s", (_name, register, expected) => {
    expect(paths(register)).toEqual(expected)
  })
})

describe("client catalog: the rules of a catalog the data runtime relies on", () => {
  const organization = {
    ...catalogEntry({ name: "Organization" }),
    id: ORGANIZATION_ID,
  }
  const task = catalogEntry()
  const catalogOf = (...objects: unknown[]) => ({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    defaultLocale: "en",
    application: { name: "TestApp" },
    snapshotHash: "hash-1",
    objects,
  })
  const paths = (value: unknown) =>
    clientCatalogSchema
      .safeParse(value)
      .error?.issues.map((issue) => issue.path) ?? []

  it("accepts a scope column that is an attribute column", () => {
    expect(
      clientCatalogSchema.safeParse(catalogOf(task, organization)).success
    ).toBe(true)
  })

  it("refuses a scope column without an attribute at its path", () => {
    expect(
      paths(catalogOf({ ...task, scopeColumn: "nope" }, organization))
    ).toContainEqual(["objects", 0, "scopeColumn"])
  })

  // Умовне публічне читання — факт лише сервера (Р-D1-12): каталог отримує
  // кожен користувач, тож зайвий факт відхиляє сама схема, а не лише проєкція.
  it("refuses publicReadPublished, which only the runtime catalog has", () => {
    const published = { publicReadPublished: "anon" as const }
    expect(
      clientCatalogSchema.safeParse(
        catalogOf({ ...task, ...published }, organization)
      ).error?.issues
    ).toMatchObject([
      {
        code: "unrecognized_keys",
        path: ["objects", 0],
        keys: ["publicReadPublished"],
      },
    ])
    expect(
      runtimeObjectSchema.safeParse(runtimeObject(published)).success
    ).toBe(true)
  })

  it("accepts the key as the scope column of a scope root", () => {
    expect(
      clientCatalogSchema.safeParse(
        catalogOf(
          { ...organization, scopeColumn: organization.key },
          { ...task, scopeColumn: undefined }
        )
      ).success
    ).toBe(true)
  })
})
