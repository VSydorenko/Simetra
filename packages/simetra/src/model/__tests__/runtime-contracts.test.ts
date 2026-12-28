import { describe, expect, expectTypeOf, it } from "vitest"
import {
  BATCH_MAX,
  MARK_TARGETS_MAX,
  batchSchema,
  castTypeSchema,
  ERROR_PATH_KINDS,
  defineObjectModule,
  OBJECT_MODULE_KEYS,
  operationSchema,
  PHASE_STEPS,
  readQuerySchema,
  runtimeAttributeSchema,
  TABULAR_LINES_MAX,
  runtimeCatalogSchema,
  serviceClaimsRefusal,
  sessionClaimsSchema,
  type Candidate,
  type CommandError,
  type FillResult,
  type ObjectModule,
  type Problem,
} from "../runtime"

const object = { kind: "Catalog", name: "Client" } as const
const id = "0f9a3c1e-5b7d-4e2a-9c8b-1d2e3f4a5b6c"
// UUID без RFC-варіанта: Postgres його приймає, тож і контракт мусить.
const nonRfcId = "00000000-0000-0000-0000-000000000001"

describe("operationSchema", () => {
  it.each([
    ["create", { action: "create", object, id: nonRfcId, values: {} }],
    [
      "update",
      {
        action: "update",
        object,
        id,
        expectedVersion: 1,
        tabularSections: { Lines: [{ lineKey: id }] },
      },
    ],
    [
      "markDeletion",
      { action: "markDeletion", object, id, expectedVersion: 2, mark: true },
    ],
    ["delete", { action: "delete", object, id, expectedVersion: 3 }],
  ])("accepts %s", (_, input) => {
    expect(operationSchema.safeParse(input).success).toBe(true)
  })

  it.each([
    [
      "create with expectedVersion",
      { action: "create", object, id, expectedVersion: 1 },
    ],
    // `expectedVersion` в `update` необов'язковий: умову безпеки
    // `deleteIds` тепер тримає запобіжник `prepareInput` (тест у
    // `server/__tests__/phase.test.ts`); у `delete` версія обов'язкова.
    ["delete without expectedVersion", { action: "delete", object, id }],
    [
      "markDeletion without mark",
      { action: "markDeletion", object, id, expectedVersion: 1 },
    ],
    ["delete without id", { action: "delete", object, expectedVersion: 1 }],
    ["an unknown action", { action: "administerRights", object, id }],
    ["an unknown key", { action: "create", object, id, extra: 1 }],
    ["a non-UUID id", { action: "create", object, id: "client-1" }],
    ["object as a string", { action: "create", object: "Client", id }],
    [
      "a zero expectedVersion",
      { action: "delete", object, id, expectedVersion: 0 },
    ],
    // Версія поза безпечним цілим втратила б точність у JS.
    [
      "an unsafe expectedVersion",
      { action: "delete", object, id, expectedVersion: 2 ** 53 },
    ],
  ])("rejects %s", (_, input) => {
    expect(operationSchema.safeParse(input).success).toBe(false)
  })
})

/** `n` різних UUID: номер у хвостовій групі. */
const uniqueIds = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => `0f9a3c1e-5b7d-4e2a-9c8b-${i.toString(16).padStart(12, "0")}`
  )

describe("operationSchema deleteIds", () => {
  const other = "1f9a3c1e-5b7d-4e2a-9c8b-1d2e3f4a5b6c"
  const update = (extra: object) => ({
    action: "update",
    object,
    id,
    expectedVersion: 1,
    tabularSections: { Lines: [] },
    ...extra,
  })

  it("accepts deleteIds of a section the update carries", () => {
    expect(
      operationSchema.safeParse(
        update({ deleteIds: { Lines: [id, nonRfcId] } })
      ).success
    ).toBe(true)
  })

  it.each<[string, object, string]>([
    [
      "a section outside tabularSections",
      update({ deleteIds: { Other: [id] } }),
      "deleteIds.Other",
    ],
    [
      "deleteIds without tabularSections",
      {
        action: "update",
        object,
        id,
        expectedVersion: 1,
        deleteIds: { Lines: [id] },
      },
      "deleteIds.Lines",
    ],
    [
      "a duplicate id",
      update({ deleteIds: { Lines: [id, other, id] } }),
      "deleteIds.Lines.2",
    ],
    // Postgres рівняє UUID без огляду на регістр: це той самий рядок.
    [
      "a duplicate id in another case",
      update({ deleteIds: { Lines: [id, id.toUpperCase()] } }),
      "deleteIds.Lines.1",
    ],
    [
      "a non-UUID id",
      update({ deleteIds: { Lines: ["x"] } }),
      "deleteIds.Lines.0",
    ],
    [
      "deleteIds of one section over TABULAR_LINES_MAX",
      update({ deleteIds: { Lines: uniqueIds(TABULAR_LINES_MAX + 1) } }),
      "deleteIds.Lines",
    ],
    [
      "deleteIds on create",
      { action: "create", object, id, deleteIds: { Lines: [id] } },
      "",
    ],
  ])("rejects %s", (_, input, path) => {
    const parsed = operationSchema.safeParse(input)
    expect(parsed.success).toBe(false)
    expect(parsed.error!.issues[0]!.path.join(".")).toBe(path)
  })

  // Пошук дублікатів через `indexOf` був квадратичним і блокував цикл подій
  // ще до бюджету команди; межа й `Set` тримають розбір лінійним. Поріг
  // щедрий: квадратичний пошук на межі — десятки мс, тож він ловить лише
  // грубий регрес, зате не флейкає.
  it("accepts TABULAR_LINES_MAX unique ids of one section fast", () => {
    const input = update({
      deleteIds: { Lines: uniqueIds(TABULAR_LINES_MAX) },
    })
    const started = performance.now()
    const parsed = operationSchema.safeParse(input)
    expect(performance.now() - started).toBeLessThan(200)
    expect(parsed.success).toBe(true)
  })
})

describe("batchSchema", () => {
  it("rejects an empty batch", () => {
    expect(batchSchema.safeParse([]).success).toBe(false)
  })
})

describe("MARK_TARGETS_MAX", () => {
  // Межа тримає час під advisory-замком ієрархії нижчим за типовий `lockTimeoutMs`.
  it("is 50", () => {
    expect(MARK_TARGETS_MAX).toBe(50)
  })
})

describe("BATCH_MAX", () => {
  it("is 500", () => {
    expect(BATCH_MAX).toBe(500)
  })
})

describe("readQuerySchema", () => {
  const register = { kind: "AccumulationRegister", name: "Stock" }
  const where = { attribute: "code", op: "eq", value: "A" }
  const order = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      attribute: `a${i}`,
      direction: "asc",
    }))
  const names = (n: number) => Array.from({ length: n }, (_, i) => `r${i}`)
  // `undefined` — запит проходить; інакше — шлях першої відмови: гілку форми
  // обирає наявний ключ (`id`, `count`), тож шлях не губиться в union.
  it.each<[string, unknown, string | undefined]>([
    ["a card", { object, id }, undefined],
    ["a card by a non-RFC id", { object, id: nonRfcId }, undefined],
    ["a bare page", { object, limit: 200 }, undefined],
    [
      "a page with every field",
      {
        object,
        where,
        orderBy: [
          { attribute: "code", direction: "desc", nulls: "last" },
          { attribute: "ref", direction: "asc" },
        ],
        offset: 10_000,
        limit: 1,
      },
      undefined,
    ],
    [
      "five orderBy entries",
      { object, orderBy: order(5), limit: 1 },
      undefined,
    ],
    ["a count", { object, where, count: true }, undefined],
    ["a limit over 200", { object, limit: 201 }, "limit"],
    ["a zero limit", { object, limit: 0 }, "limit"],
    ["a page without limit", { object }, "limit"],
    ["an offset over 10 000", { object, offset: 10_001, limit: 1 }, "offset"],
    ["six orderBy entries", { object, orderBy: order(6), limit: 1 }, "orderBy"],
    ["an empty orderBy", { object, orderBy: [], limit: 1 }, "orderBy"],
    [
      "an orderBy without direction",
      { object, orderBy: [{ attribute: "code" }], limit: 1 },
      "orderBy.0.direction",
    ],
    ["a P4-A after", { object, after: id, limit: 1 }, ""],
    [
      "a P4-A equality map",
      { object, where: { code: "A" }, limit: 1 },
      "where",
    ],
    [
      "a bad filter node",
      { object, where: { and: [where, { search: "x" }] }, count: true },
      "where.and.1",
    ],
    ["a count false", { object, count: false }, "count"],
    ["a count with limit", { object, count: true, limit: 1 }, ""],
    ["a card with where", { object, id, where }, ""],
    ["a card by a non-UUID", { object, id: "x" }, "id"],
    ["a card with include", { object, id, include: ["region"] }, undefined],
    [
      "a page with 16 includes",
      { object, include: names(16), limit: 1 },
      undefined,
    ],
    ["an empty include", { object, id, include: [] }, "include"],
    ["17 includes", { object, include: names(17), limit: 1 }, "include"],
    [
      "a repeated include",
      { object, id, include: ["region", "owner", "region"] },
      "include.2",
    ],
    ["a count with include", { object, count: true, include: ["a"] }, ""],
    [
      "a card with every section",
      { object, id, tabularSections: true },
      undefined,
    ],
    [
      "a card with named sections and include",
      { object, id, tabularSections: ["Lines"], include: ["region"] },
      undefined,
    ],
    [
      "an empty tabularSections",
      { object, id, tabularSections: [] },
      "tabularSections",
    ],
    [
      "a repeated section",
      { object, id, tabularSections: ["Lines", "Lines"] },
      "tabularSections.1",
    ],
    [
      "tabularSections false",
      { object, id, tabularSections: false },
      "tabularSections",
    ],
    [
      "tabularSections in a page",
      { object, tabularSections: true, limit: 1 },
      "",
    ],
    [
      "the lines of an owner",
      { object, tabularSection: "Lines", owner: id },
      undefined,
    ],
    [
      "an owner that is not a UUID",
      { object, tabularSection: "Lines", owner: "x" },
      "owner",
    ],
    [
      "the lines of an owner with a limit",
      { object, tabularSection: "Lines", owner: id, limit: 1 },
      "",
    ],
    [
      "a section page",
      {
        object,
        tabularSection: "Lines",
        where: { attribute: "parent", op: "eq", value: id },
        orderBy: [{ attribute: "qty", direction: "desc" }],
        offset: 1,
        limit: 200,
      },
      undefined,
    ],
    [
      "a section page with a limit over 200",
      { object, tabularSection: "Lines", limit: 201 },
      "limit",
    ],
    [
      "a register page of 2 000 rows",
      { register, source: "movements", limit: 2_000 },
      undefined,
    ],
    [
      "a register page over 2 000 rows",
      { register, source: "movements", limit: 2_001 },
      "limit",
    ],
    [
      "a section page without limit",
      { object, tabularSection: "Lines" },
      "limit",
    ],
    [
      "a section count",
      { object, tabularSection: "Lines", where, count: true },
      undefined,
    ],
    [
      "include in a section page",
      { object, tabularSection: "Lines", include: ["a"], limit: 1 },
      "",
    ],
  ])("%s", (_, input, path) => {
    const parsed = readQuerySchema.safeParse(input)
    expect(
      parsed.success ? undefined : parsed.error.issues[0]!.path.join(".")
    ).toBe(path)
  })
})

describe("sessionClaimsSchema", () => {
  it("rejects an empty sub", () => {
    expect(sessionClaimsSchema.safeParse({ sub: "" }).success).toBe(false)
  })

  it("keeps extra claims", () => {
    expect(
      sessionClaimsSchema.parse({ sub: id, role: "simetra_user" })
    ).toEqual({ sub: id, role: "simetra_user" })
  })

  it.each([id, nonRfcId])("keeps a pin %s", (pin) => {
    expect(sessionClaimsSchema.parse({ sub: id, pin })).toEqual({
      sub: id,
      pin,
    })
  })

  it("leaves claims without a pin without one", () => {
    const claims = sessionClaimsSchema.parse({ sub: id })
    expect(claims).toEqual({ sub: id })
    expect("pin" in claims).toBe(false)
  })

  it.each([["not-a-uuid"], [""], [42], [null]])("rejects a pin %j", (pin) => {
    expect(sessionClaimsSchema.safeParse({ sub: id, pin }).success).toBe(false)
  })

  // Службові claims (спека ключів §5.4): форма значення й відмови службових
  // claims. Кожна відмова — окремий випадок з інакше дійсними значеннями, тож
  // мутація кожної гілки предиката червонить свій рядок.
  describe("service claims", () => {
    const hash = "0123456789abcdef".repeat(4)
    const machine = { sub: id, principal_key: hash, is_anonymous: false }
    const system = { sub: id, system: true, is_anonymous: false }

    it.each<[string, Record<string, unknown>]>([
      ["a machine session", machine],
      ["a system session", system],
      // Анонімність `false` — форма службових claims; без claim теж
      // проходить: вид сесії судить T3 (`sessionKind`), а не схема.
      [
        "a machine session without the anonymous claim",
        { sub: id, principal_key: hash },
      ],
      [
        "a human session with act and pin",
        { sub: id, act: { sub: id }, pin: id },
      ],
      // Анонімна сесія без службових claims іде, як сьогодні.
      ["an anonymous session", { sub: id, is_anonymous: true }],
      [
        "a system session with a job initiator",
        { sub: id, system: true, initiator: { job: "nightly.sync" } },
      ],
      [
        "a system session with a user and job initiator",
        { sub: id, system: true, initiator: { userId: id, job: "x" } },
      ],
    ])("accepts %s", (_, claims) => {
      expect(sessionClaimsSchema.parse(claims)).toEqual(claims)
    })

    it.each<[string, Record<string, unknown>]>([
      [
        "a key hash in upper case",
        { ...machine, principal_key: hash.toUpperCase() },
      ],
      ["a short key hash", { ...machine, principal_key: hash.slice(1) }],
      [
        "a key hash outside hex",
        { ...machine, principal_key: `g${hash.slice(1)}` },
      ],
      [
        "a raw key instead of its hash",
        { ...machine, principal_key: `smk_${"A".repeat(43)}` },
      ],
      ["a null key hash", { ...machine, principal_key: null }],
      ["system false", { ...system, system: false }],
      ["system as text", { ...system, system: "true" }],
      ["both service claims", { ...machine, system: true }],
      ["a machine session with act", { ...machine, act: { sub: id } }],
      ["a system session with act", { ...system, act: { sub: id } }],
      ["a machine session with a pin", { ...machine, pin: id }],
      ["a system session with a pin", { ...system, pin: id }],
      [
        "a machine session marked anonymous",
        { ...machine, is_anonymous: true },
      ],
      ["a system session marked anonymous", { ...system, is_anonymous: true }],
      [
        "initiator beside a human session",
        { sub: id, initiator: { job: "x" } },
      ],
      [
        "initiator beside a machine session",
        { ...machine, initiator: { job: "x" } },
      ],
      [
        "initiator beside system false",
        { ...system, system: false, initiator: { job: "x" } },
      ],
      [
        "initiator beside system as text",
        { ...system, system: "true", initiator: { job: "x" } },
      ],
      ["an empty initiator", { ...system, initiator: {} }],
      [
        "an initiator with a foreign key",
        { ...system, initiator: { job: "x", name: "a" } },
      ],
      ["a null initiator", { ...system, initiator: null }],
      // Текстову форму SQL судить так само (`->> … = 'true'`).
      [
        "a machine session marked anonymous as text",
        { ...machine, is_anonymous: "true" },
      ],
    ])("rejects %s", (_, claims) => {
      expect(sessionClaimsSchema.safeParse(claims).success).toBe(false)
    })
  })
})

// Та сама функція — для схеми й для серіалізатора claims T3 (спека ключів
// §5.4), тож вона судить сирі claims без розбору схеми.
describe("serviceClaimsRefusal", () => {
  const hash = "0123456789abcdef".repeat(4)

  it.each<[string, Record<string, unknown>, string | undefined]>([
    ["human claims", { sub: id, act: { sub: id }, pin: id }, undefined],
    [
      "machine claims",
      { sub: id, principal_key: hash, is_anonymous: false },
      undefined,
    ],
    [
      "both service claims",
      { sub: id, principal_key: hash, system: true },
      "system",
    ],
    ["act", { sub: id, system: true, act: { sub: id } }, "act"],
    ["a pin", { sub: id, principal_key: hash, pin: id }, "pin"],
    [
      "the anonymous claim",
      { sub: id, system: true, is_anonymous: true },
      "is_anonymous",
    ],
    // Наявність — за власним ключем, як `?` у базі: значення не тієї форми
    // все одно робить гілку службовою.
    [
      "act next to a malformed service claim",
      { sub: id, system: "yes", act: { sub: id } },
      "act",
    ],
    [
      "initiator beside a human session",
      { sub: id, initiator: { job: "x" } },
      "initiator",
    ],
    [
      "initiator beside a machine session",
      { sub: id, principal_key: hash, initiator: { job: "x" } },
      "initiator",
    ],
    [
      "initiator beside system false",
      { sub: id, system: false, initiator: { job: "x" } },
      "initiator",
    ],
    [
      "initiator beside system as text",
      { sub: id, system: "true", initiator: { job: "x" } },
      "initiator",
    ],
    [
      "an empty initiator on a system session",
      { sub: id, system: true, initiator: {} },
      "initiator",
    ],
    [
      "a malformed initiator job",
      { sub: id, system: true, initiator: { job: "X!" } },
      "initiator",
    ],
    [
      "a null initiator on a system session",
      { sub: id, system: true, initiator: null },
      "initiator",
    ],
    [
      "a valid job initiator on a system session",
      { sub: id, system: true, initiator: { job: "nightly.sync" } },
      undefined,
    ],
    [
      "a valid user initiator on a system session",
      { sub: id, system: true, initiator: { userId: id } },
      undefined,
    ],
  ])("%s", (_, claims, path) => {
    expect(serviceClaimsRefusal(claims)?.path).toBe(path)
  })

  it("names the code in every refusal message", () => {
    const refusals = [
      { sub: id, initiator: { job: "x" } },
      { sub: id, system: true, initiator: {} },
      { sub: id, system: true, principal_key: hash },
      { sub: id, system: true, act: { sub: id } },
      { sub: id, system: true, is_anonymous: true },
    ].map((claims) => serviceClaimsRefusal(claims)?.message)
    for (const message of refusals)
      expect(message).toMatch(/\(session\.[a-z-]+\)$/)
  })

  it("ignores a service claim inherited from the prototype", () => {
    const claims = Object.create({ system: true }) as Record<string, unknown>
    claims.sub = id
    claims.act = { sub: id }
    expect(serviceClaimsRefusal(claims)).toBeUndefined()
  })
})

describe("castTypeSchema", () => {
  it.each([
    ["text", true],
    ["timestamp with time zone", true],
    ["numeric[]", true],
    // Тип користувача (енам) у каталог рантайму не потрапляє: лапок немає.
    ['"public"."OrderStatus"[]', false],
    ['"public"."OrderStatus"', false],
    ["text or true", false],
    ["numeric(12,2)", false],
    ["character", false],
    ['"pub"lic"."X"', false],
  ])("parses %s as %s", (input, ok) => {
    expect(castTypeSchema.safeParse(input).success).toBe(ok)
  })
})

describe("runtimeAttributeSchema", () => {
  const attribute = {
    name: "status",
    column: "status",
    pgType: "text",
    castType: "text",
    type: "Ref",
    required: false,
    insert: true,
    update: true,
  }

  it.each([
    ["the minimal form", true, attribute],
    [
      "minimal enumValues",
      true,
      { ...attribute, enumValues: [{ name: "Open", label: "open" }] },
    ],
    [
      "a minimal pair",
      true,
      {
        ...attribute,
        pair: {
          typeColumn: "status_type",
          targets: [{ object, label: "client" }],
        },
      },
    ],
    [
      "a ref with its constraint",
      true,
      { ...attribute, ref: { object: id, constraint: "t_status_fkey" } },
    ],
    [
      "a ref marked crossScope",
      true,
      {
        ...attribute,
        ref: { object: id, constraint: "t_status_fkey", crossScope: true },
      },
    ],
    // Позначка є лише як істина: `false` — друга форма того самого факту.
    [
      "a ref with crossScope: false",
      false,
      {
        ...attribute,
        ref: { object: id, constraint: "t_status_fkey", crossScope: false },
      },
    ],
    [
      "a ref without a constraint",
      false,
      { ...attribute, ref: { object: id } },
    ],
    ["an unknown key", false, { ...attribute, extra: 1 }],
    ["a negative scale", false, { ...attribute, scale: -1 }],
  ])("parses %s as %s", (_, ok, input) => {
    expect(runtimeAttributeSchema.safeParse(input).success).toBe(ok)
  })
})

describe("runtimeCatalogSchema", () => {
  const catalog = {
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    scopeKinds: false,
    snapshotHash: "abc",
    objects: [],
  }

  it("accepts format 1", () => {
    expect(runtimeCatalogSchema.safeParse(catalog).success).toBe(true)
  })

  it("rejects format 2", () => {
    expect(
      runtimeCatalogSchema.safeParse({ ...catalog, format: 2 }).success
    ).toBe(false)
  })
})

describe("object module", () => {
  it("delete raises no module event", () => {
    expect(PHASE_STEPS.delete).not.toHaveProperty("event")
    expect(PHASE_STEPS.markDeletion.event).toBe("write")
  })

  it("defineObjectModule returns the module itself", () => {
    const module: ObjectModule = { onWrite: () => undefined }
    expect(defineObjectModule(module)).toBe(module)
  })

  it("a typed module fits the module map", () => {
    const typed = defineObjectModule<{ code: string }>({
      beforeWrite: ({ draft }) => draft,
    })
    // Присвоєння, а не лише expectTypeOf: typecheck зламається, якщо модуль
    // типу сутності перестане вкладатися в мапу модулів host-а.
    const modules: Record<string, ObjectModule<object>> = {
      "Catalog.Client": typed,
    }
    expectTypeOf(typed).toExtend<ObjectModule<object>>()
    expect(modules["Catalog.Client"]).toBe(typed)
  })

  // Форма згенерованої сутності: рядок ТЧ — interface.
  interface Line {
    ref: string
    qty: number
    note: string | null
  }
  type Order = { code: string; tabularSections: { lines: Line[] } }

  it("filling takes the sections and cells of the entity", () => {
    const typed = defineObjectModule<Order>({
      filling: ({ draft }) => {
        const lines: Line[] = [{ ref: id, qty: 1, note: null }]
        expectTypeOf(draft.tabularSections?.lines?.[0]?.qty).toEqualTypeOf<
          number | null | undefined
        >()
        return { values: { code: null }, tabularSections: { lines } }
      },
    })
    expectTypeOf(typed).toExtend<ObjectModule<object>>()
    // Новий рядок без ключа й частини клітинок; `null` стирає.
    expectTypeOf({
      tabularSections: { lines: [{ qty: null }] },
    }).toExtend<FillResult<Order>>()
    const wrong: FillResult<Order>[] = [
      // @ts-expect-error a section the entity does not have
      { tabularSections: { linez: [] } },
      // @ts-expect-error a cell the row does not have
      { tabularSections: { lines: [{ amount: 1 }] } },
      // @ts-expect-error an attribute the entity does not have
      { values: { title: "x" } },
    ]
    expect(wrong).toHaveLength(3)
  })

  it("a candidate gives its lines on demand, by the sections of the entity", () => {
    type Rows = Awaited<ReturnType<Candidate<Order>["rows"]>>
    expectTypeOf<
      Parameters<Candidate<Order>["rows"]>[0]
    >().toEqualTypeOf<"lines">()
    expectTypeOf<Rows[number]["qty"]>().toEqualTypeOf<
      number | null | undefined
    >()
    // Рядків без запиту немає: у шапці їх не видно.
    expectTypeOf<Candidate<Order>["values"]>().not.toHaveProperty(
      "tabularSections"
    )
    // Рядки кандидата йдуть назад у відповідь, як є.
    expectTypeOf<{ tabularSections: { lines: Rows } }>().toExtend<
      FillResult<Order>
    >()
    // Сутність без згенерованого типу: назва будь-яка.
    expectTypeOf<
      Parameters<Candidate<object>["rows"]>[0]
    >().toEqualTypeOf<string>()
  })
})

describe("fillCheck", () => {
  type Check = NonNullable<ObjectModule<{ code: string }>["fillCheck"]>
  type Ctx = Parameters<Check>[0]["ctx"]

  it("is a key of a module and returns a list, also through a promise", () => {
    expect(OBJECT_MODULE_KEYS).toContain("fillCheck")
    const typed = defineObjectModule<{ code: string }>({
      fillCheck: ({ candidate, forPosting }) =>
        forPosting && candidate.values.code == null
          ? [{ code: "client.code", path: "code" }]
          : [],
    })
    expectTypeOf(typed).toExtend<ObjectModule<object>>()
    expectTypeOf<Promise<Problem[]>>().toExtend<ReturnType<Check>>()
  })

  it("only reads: its context neither refuses nor writes", () => {
    expectTypeOf<Ctx>().toHaveProperty("read")
    expectTypeOf<Ctx>().not.toHaveProperty("reject")
    expectTypeOf<Ctx>().not.toHaveProperty("run")
    expectTypeOf<Ctx>().not.toHaveProperty("afterCommit")
  })
})

describe("CommandError path kind", () => {
  it("lists the namespaces of a path", () => {
    expect(ERROR_PATH_KINDS).toEqual([
      "structural",
      "attribute",
      "expectedValues",
      "creatorMember",
      "record",
    ])
  })

  it("a path comes with its kind, an error without a path has neither", () => {
    const withPath: CommandError = {
      code: "command.invalid",
      path: "title",
      pathKind: "attribute",
    }
    const withoutPath: CommandError = { code: "command.invalid" }
    // @ts-expect-error `path` without `pathKind` must not compile (#349)
    const noKind: CommandError = { code: "command.invalid", path: "title" }
    // @ts-expect-error `pathKind` without `path` must not compile
    const noPath: CommandError = {
      code: "command.invalid",
      pathKind: "attribute",
    }
    expect([withPath, withoutPath, noKind, noPath]).toHaveLength(4)
  })
})
