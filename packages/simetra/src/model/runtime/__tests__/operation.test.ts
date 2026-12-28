import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  BATCH_MAX,
  OBJECT_OPERATIONS,
  PHASE_STEPS,
  REGISTER_WRITE_MODE_ACTIONS,
  REGISTER_WRITE_MODES,
  batchSchema,
  expectedRefusalOf,
  isStandardCommandOperation,
  operationSchema,
  type ObjectOperation,
  type PhaseSteps,
} from "../operation"
import { TABULAR_LINES_MAX } from "../read"

const ID = "11111111-1111-4111-8111-111111111111"
const OBJECT = { kind: "Catalog", name: "Organization" }

/**
 * Форми схеми операції. Обов'язковість `id` і дозвіл `creatorMember` — факти
 * каталогу (`operations.create.root`), їх вирішує T3 `prepareInput`.
 */
describe("operationSchema", () => {
  // `envelope.ts` розбирає варіанти за позицією: нові — лише в кінці.
  it("appends publish, unpublish, issueInvitation, post, unpost, provisionPrincipal, issuePrincipalKey, revokePrincipalKey and write: earlier variants keep their positions", () => {
    expect(OBJECT_OPERATIONS).toEqual([
      "create",
      "update",
      "markDeletion",
      "delete",
      "publish",
      "unpublish",
      "issueInvitation",
      "post",
      "unpost",
      "provisionPrincipal",
      "issuePrincipalKey",
      "revokePrincipalKey",
      "write",
    ])
    expect(operationSchema.options.map((o) => o.shape.action.value)).toEqual([
      "create",
      "update",
      "markDeletion",
      "delete",
      "publish",
      "unpublish",
      "issueInvitation",
      "post",
      "unpost",
      "provisionPrincipal",
      "issuePrincipalKey",
      "revokePrincipalKey",
      "write",
    ])
    // Стандартної кнопки регістр не має.
    expect(isStandardCommandOperation("write")).toBe(false)
  })

  it("PHASE_STEPS names every operation and the event it raises", () => {
    const steps: Record<ObjectOperation, PhaseSteps | undefined> = PHASE_STEPS
    const events = Object.entries(steps).map(([action, cells]) => [
      action,
      cells === undefined ? "no phase" : (cells.event ?? "no event"),
    ])
    expect(Object.fromEntries(events)).toEqual({
      create: "write",
      update: "write",
      markDeletion: "write",
      delete: "no event",
      publish: "write",
      unpublish: "write",
      // Видача не змінює рядка: подія довідника членства не піднімається.
      issueInvitation: "no phase",
      post: "posting",
      unpost: "undoPosting",
      // Провізія значень клієнта не пише: хуків об'єкта не піднімає.
      provisionPrincipal: "no phase",
      // Ключі живуть поза рядком «Користувачів»: хуків немає.
      issuePrincipalKey: "no phase",
      revokePrincipalKey: "no phase",
      // Регістр модуля об'єкта не має.
      write: "no phase",
    })
  })

  it("PHASE_STEPS checks what is missing on create, update and post alone", () => {
    const steps: Record<ObjectOperation, PhaseSteps | undefined> = PHASE_STEPS
    expect(
      Object.entries(steps)
        .filter(([, cells]) => cells?.fillCheck === true)
        .map(([action]) => action)
    ).toEqual(["create", "update", "post"])
  })

  // Спека ключів §5.3: принципал за `id`, `key` — лише у відкликанні.
  it.each<[string, unknown, boolean]>([
    ["an issue", { action: "issuePrincipalKey", object: OBJECT, id: ID }, true],
    [
      "an issue with a key",
      { action: "issuePrincipalKey", object: OBJECT, id: ID, key: ID },
      false,
    ],
    [
      "an issue with a version",
      {
        action: "issuePrincipalKey",
        object: OBJECT,
        id: ID,
        expectedVersion: 1,
      },
      false,
    ],
    [
      "an issue without an id",
      { action: "issuePrincipalKey", object: OBJECT },
      false,
    ],
    [
      "a revoke of every key",
      { action: "revokePrincipalKey", object: OBJECT, id: ID },
      true,
    ],
    [
      "a revoke of one key",
      { action: "revokePrincipalKey", object: OBJECT, id: ID, key: ID },
      true,
    ],
    [
      "a revoke of a key that is not a UUID",
      { action: "revokePrincipalKey", object: OBJECT, id: ID, key: "k1" },
      false,
    ],
    [
      "a revoke with a user",
      { action: "revokePrincipalKey", object: OBJECT, id: ID, user: ID },
      false,
    ],
  ])("principal keys: %s", (_, op, ok) => {
    expect(operationSchema.safeParse(op).success).toBe(ok)
  })

  // `user` необов'язковий: чи він потрібен, залежить від об'єкта (довідник
  // членства чи «Користувачі»), якого T0 не знає — це перевіряє T3.
  it.each<[string, unknown, boolean]>([
    [
      "a machine on a member",
      {
        action: "provisionPrincipal",
        object: OBJECT,
        id: ID,
        user: ID,
        kind: "machine",
        description: "crm",
      },
      true,
    ],
    [
      "a system without a user",
      {
        action: "provisionPrincipal",
        object: OBJECT,
        id: ID,
        kind: "system",
        description: "",
      },
      true,
    ],
    [
      "a human kind",
      {
        action: "provisionPrincipal",
        object: OBJECT,
        id: ID,
        kind: "human",
        description: "x",
      },
      false,
    ],
    [
      "an agent kind",
      {
        action: "provisionPrincipal",
        object: OBJECT,
        id: ID,
        kind: "agent",
        description: "x",
      },
      false,
    ],
    [
      "no kind",
      {
        action: "provisionPrincipal",
        object: OBJECT,
        id: ID,
        description: "x",
      },
      false,
    ],
    [
      "no description",
      { action: "provisionPrincipal", object: OBJECT, id: ID, kind: "machine" },
      false,
    ],
    [
      "a user that is not a UUID",
      {
        action: "provisionPrincipal",
        object: OBJECT,
        id: ID,
        user: "x",
        kind: "machine",
        description: "x",
      },
      false,
    ],
    [
      "a version",
      {
        action: "provisionPrincipal",
        object: OBJECT,
        id: ID,
        kind: "machine",
        description: "x",
        expectedVersion: 1,
      },
      false,
    ],
  ])("provisionPrincipal with %s", (_, op, ok) => {
    expect(operationSchema.safeParse(op).success).toBe(ok)
  })

  it.each(["post", "unpost"])(
    "%s takes an id and an optional version",
    (action) => {
      const op = { action, object: OBJECT, id: ID }
      expect(operationSchema.safeParse(op).success).toBe(true)
      expect(
        operationSchema.safeParse({ ...op, expectedVersion: 3 }).success
      ).toBe(true)
      expect(
        operationSchema.safeParse({ ...op, expectedVersion: 0 }).success
      ).toBe(false)
      // Значень немає: проведення читає рядок, а не приймає його зміни.
      expect(operationSchema.safeParse({ ...op, values: {} }).success).toBe(
        false
      )
      expect(
        operationSchema.safeParse({ action, object: OBJECT }).success
      ).toBe(false)
    }
  )

  it.each(["update", "markDeletion"])("%s may omit the version", (action) => {
    const op = { action, object: OBJECT, id: ID, mark: true }
    expect(
      operationSchema.safeParse(
        action === "update" ? { action, object: OBJECT, id: ID } : op
      ).success
    ).toBe(true)
  })

  it.each<[string, unknown, boolean]>([
    ["an id", { action: "issueInvitation", object: OBJECT, id: ID }, true],
    ["no id", { action: "issueInvitation", object: OBJECT }, false],
    [
      "an id that is not a UUID",
      { action: "issueInvitation", object: OBJECT, id: "x" },
      false,
    ],
    // Рядка операція не змінює: версії й значень вона не приймає.
    [
      "a version",
      { action: "issueInvitation", object: OBJECT, id: ID, expectedVersion: 1 },
      false,
    ],
    [
      "values",
      { action: "issueInvitation", object: OBJECT, id: ID, values: {} },
      false,
    ],
  ])("issueInvitation with %s", (_, op, ok) => {
    expect(operationSchema.safeParse(op).success).toBe(ok)
  })

  it.each(["publish", "unpublish"])(
    "%s takes an id and a version",
    (action) => {
      const op = { action, object: OBJECT, id: ID, expectedVersion: 1 }
      expect(operationSchema.safeParse(op).success).toBe(true)
      expect(
        operationSchema.safeParse({ ...op, expectedVersion: undefined }).success
      ).toBe(false)
      expect(operationSchema.safeParse({ ...op, values: {} }).success).toBe(
        false
      )
    }
  )

  it.each<[string, unknown, boolean]>([
    ["create with an id", { action: "create", object: OBJECT, id: ID }, true],
    ["create without an id", { action: "create", object: OBJECT }, true],
    [
      "create with creatorMember",
      { action: "create", object: OBJECT, creatorMember: { title: "x" } },
      true,
    ],
    [
      "create with an empty creatorMember",
      { action: "create", object: OBJECT, creatorMember: {} },
      true,
    ],
    [
      "creatorMember that is not an object",
      { action: "create", object: OBJECT, creatorMember: [] },
      false,
    ],
    [
      "create with an id that is not a UUID",
      { action: "create", object: OBJECT, id: "x" },
      false,
    ],
    [
      "update without an id",
      { action: "update", object: OBJECT, expectedVersion: 1 },
      false,
    ],
    [
      "update with expectedValues equal in keys to values",
      {
        action: "update",
        object: OBJECT,
        id: ID,
        expectedVersion: 1,
        values: { a: 2 },
        expectedValues: { a: 1 },
      },
      true,
    ],
    [
      "update with expectedValues without values",
      {
        action: "update",
        object: OBJECT,
        id: ID,
        expectedVersion: 1,
        expectedValues: { a: 1 },
      },
      false,
    ],
    [
      "update with empty expectedValues and values",
      {
        action: "update",
        object: OBJECT,
        id: ID,
        expectedVersion: 1,
        values: {},
        expectedValues: {},
      },
      false,
    ],
    [
      "update with expectedValues keys differing from values",
      {
        action: "update",
        object: OBJECT,
        id: ID,
        expectedVersion: 1,
        values: { a: 2, b: 3 },
        expectedValues: { a: 1 },
      },
      false,
    ],
    [
      "update with expectedValues and tabularSections",
      {
        action: "update",
        object: OBJECT,
        id: ID,
        expectedVersion: 1,
        values: { a: 2 },
        expectedValues: { a: 1 },
        tabularSections: { lines: [] },
      },
      false,
    ],
    [
      "update with expectedValues and deleteIds",
      {
        action: "update",
        object: OBJECT,
        id: ID,
        expectedVersion: 1,
        values: { a: 2 },
        expectedValues: { a: 1 },
        tabularSections: { lines: [] },
        deleteIds: { lines: [ID] },
      },
      false,
    ],
    // Лише гілка `deleteIds` правила `expectedValues`: порожній `deleteIds`
    // не називає секції, тож правило «секція з tabularSections» мовчить.
    [
      "update with expectedValues and an empty deleteIds",
      {
        action: "update",
        object: OBJECT,
        id: ID,
        expectedVersion: 1,
        values: { a: 2 },
        expectedValues: { a: 1 },
        deleteIds: {},
      },
      false,
    ],
    [
      "update with creatorMember",
      {
        action: "update",
        object: OBJECT,
        id: ID,
        expectedVersion: 1,
        creatorMember: {},
      },
      false,
    ],
    [
      "markDeletion without an id",
      {
        action: "markDeletion",
        object: OBJECT,
        expectedVersion: 1,
        mark: true,
      },
      false,
    ],
    [
      "delete without a version",
      { action: "delete", object: OBJECT, id: ID },
      false,
    ],
    [
      "delete without an id",
      { action: "delete", object: OBJECT, expectedVersion: 1 },
      false,
    ],
  ])("%s", (_, input, accepted) => {
    expect(operationSchema.safeParse(input).success).toBe(accepted)
  })
})

const reasonsOf = (result: { error?: { issues: unknown[] } }) =>
  (result.error?.issues ?? []).map((issue) => {
    const { path, params } = issue as {
      path: PropertyKey[]
      params?: { reason?: unknown }
    }
    return { path, reason: params?.reason }
  })

// Запис регістра (спека запису регістра §5.3).
describe("write", () => {
  const RATES = { kind: "InformationRegister", name: "Rates" }
  const op = {
    action: "write",
    object: RATES,
    mode: "merge",
    filter: { currency: null },
    records: [{ rate: "1" }],
  }

  it("takes the object, mode, filter, records and an optional expected", () => {
    const { mode, ...withoutMode } = op
    const { filter, ...withoutFilter } = op
    const { records, ...withoutRecords } = op
    expect([mode, filter, records]).not.toContain(undefined)
    const accepted = (value: unknown) =>
      operationSchema.safeParse(value).success
    expect(
      [
        op,
        { ...op, expected: [] },
        { ...op, mode: "replace", records: [] },
        { ...op, mode: "keepExisting" },
      ].map(accepted)
    ).toEqual([true, true, true, true])
    expect(
      [
        withoutMode,
        withoutFilter,
        withoutRecords,
        { ...op, mode: "upsert" },
        { ...op, records: [1] },
        { ...op, filter: [] },
        { ...op, id: ID },
        { ...op, expectedVersion: 1 },
      ].map(accepted)
    ).toEqual(Array(8).fill(false))
  })

  it.each(["records", "expected"])(
    "%s takes TABULAR_LINES_MAX records and no more, also of a wrong form",
    (field) => {
      const reasons = (value: unknown[]) =>
        reasonsOf(batchSchema.safeParse([op, { ...op, [field]: value }]))
      expect(reasons(Array(TABULAR_LINES_MAX).fill({}))).toEqual([])
      for (const item of [{}, 1])
        expect(reasons(Array(TABULAR_LINES_MAX + 1).fill(item))).toEqual([
          { path: [1, field], reason: "tabular-too-large" },
        ])
    }
  )

  it("refuses expected with keepExisting and lets the others omit it", () => {
    const issues = (value: object) =>
      reasonsOf(operationSchema.safeParse({ ...op, ...value }))
    for (const expected of [[], [{ rate: "1" }]])
      expect(issues({ mode: "keepExisting", expected })).toEqual([
        { path: ["expected"], reason: "expected-not-allowed" },
      ])
    expect(issues({ mode: "replace" })).toEqual([])
  })

  // Порожній масив — твердження «тут нічого немає», а не пропуск.
  it.each([
    ["merge", undefined, "expected-required"],
    ["merge", [], undefined],
    ["replace", undefined, "expected-required"],
    ["replace", [], undefined],
    ["keepExisting", undefined, undefined],
    ["keepExisting", [], "expected-not-allowed"],
  ] as const)(
    "expectedRefusalOf: %s with expected %j: %s",
    (mode, expected, reason) => {
      const refusal = expectedRefusalOf({ mode, expected })
      expect(refusal?.reason).toBe(reason)
      // Код — у тексті: за ним відмову шукають.
      if (reason !== undefined) expect(refusal!.message).toContain(reason)
    }
  )

  it("names the context action of every mode", () => {
    expect(REGISTER_WRITE_MODES).toEqual(["replace", "merge", "keepExisting"])
    expect(REGISTER_WRITE_MODE_ACTIONS).toEqual({
      replace: "write",
      merge: "write",
      keepExisting: "append",
    })
  })

  // Форму входу агент бере лише звідси: схема пакета мусить нести пояснення
  // операції й кожного її поля.
  it("explains itself in the JSON Schema of the batch", () => {
    const schema = z.toJSONSchema(batchSchema, { io: "input" }) as unknown as {
      items: {
        oneOf: {
          description?: string
          properties: Record<string, { const?: string; description?: string }>
        }[]
      }
    }
    const write = schema.items.oneOf.find(
      (o) => o.properties.action!.const === "write"
    )!
    expect(write.description).toMatch(/information register/)
    for (const field of ["mode", "filter", "records", "expected"])
      expect(write.properties[field]!.description, field).toMatch(/\w{4}/)
    expect(write.properties.records).toMatchObject({
      type: "array",
      items: { type: "object" },
    })
  })
})

/**
 * Межі довжини перевіряються до розбору елементів: Zod 4 не виконує `.max`
 * масиву, коли вже є issue елемента, тож хибні елементи сховали б причину.
 */
describe("length limits", () => {
  const valid = { action: "create", object: OBJECT }
  const invalid = { action: "create", object: OBJECT, id: "x" }
  const lines = (n: number) => Array.from({ length: n }, () => ({}))

  it.each<[string, unknown[], { path: PropertyKey[]; reason: unknown }[]]>([
    ["BATCH_MAX valid operations", Array(BATCH_MAX).fill(valid), []],
    [
      "BATCH_MAX + 1 valid operations",
      Array(BATCH_MAX + 1).fill(valid),
      [{ path: [], reason: "batch-too-large" }],
    ],
    [
      "BATCH_MAX + 1 invalid operations",
      Array(BATCH_MAX + 1).fill(invalid),
      [{ path: [], reason: "batch-too-large" }],
    ],
    [
      "a section of TABULAR_LINES_MAX lines",
      [{ ...valid, tabularSections: { lines: lines(TABULAR_LINES_MAX) } }],
      [],
    ],
    [
      "a section over TABULAR_LINES_MAX lines in the second operation",
      [
        valid,
        {
          action: "update",
          object: OBJECT,
          id: ID,
          expectedVersion: 1,
          tabularSections: { lines: lines(TABULAR_LINES_MAX + 1) },
        },
      ],
      [
        {
          path: [1, "tabularSections", "lines"],
          reason: "tabular-too-large",
        },
      ],
    ],
    [
      "an over-limit section of invalid lines",
      [
        {
          ...valid,
          tabularSections: { lines: Array(TABULAR_LINES_MAX + 1).fill(1) },
        },
      ],
      [{ path: [0, "tabularSections", "lines"], reason: "tabular-too-large" }],
    ],
  ])("%s", (_, batch, issues) => {
    expect(reasonsOf(batchSchema.safeParse(batch))).toEqual(issues)
  })

  // Правило ланцюга версій агент бере лише звідси: описи інструментів його не
  // переказують. Одне визначення — бо версію несуть кілька операцій.
  it("states the version rule once and keeps each operation's own requirement", () => {
    const schema = z.toJSONSchema(batchSchema, { io: "input" }) as unknown as {
      $defs: Record<string, { description?: string; type?: string }>
      items: {
        oneOf: {
          properties: { action: { const: string }; expectedVersion?: unknown }
          required: string[]
        }[]
      }
    }
    const { description, type } = schema.$defs.ExpectedVersion!
    expect(type).toBe("integer")
    expect(
      JSON.stringify(schema).split(JSON.stringify(description))
    ).toHaveLength(2)
    const versioned = schema.items.oneOf.filter(
      (op) => op.properties.expectedVersion !== undefined
    )
    for (const op of versioned)
      expect(op.properties.expectedVersion).toEqual({
        $ref: "#/$defs/ExpectedVersion",
      })
    expect(
      Object.fromEntries(
        versioned.map((op) => [
          op.properties.action.const,
          op.required.includes("expectedVersion"),
        ])
      )
    ).toEqual({
      update: false,
      markDeletion: false,
      delete: true,
      publish: true,
      unpublish: true,
      post: false,
      unpost: false,
    })
  })

  // MCP `data-command` публікує `batchSchema` як JSON Schema входу: перевірка
  // меж не має підмінити форму елемента на `unknown`.
  it("keeps the input JSON Schema of the batch and its section rows", () => {
    const schema = z.toJSONSchema(batchSchema, { io: "input" }) as {
      minItems?: number
      items: { oneOf: { properties: Record<string, unknown> }[] }
    }
    expect(schema.minItems).toBe(1)
    const create = schema.items.oneOf[0]!.properties
    expect(create.tabularSections).toMatchObject({
      additionalProperties: { type: "array", items: { type: "object" } },
    })
  })
})
