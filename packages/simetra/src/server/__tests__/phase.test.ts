import {
  BATCH_MAX,
  batchSchema,
  operationSchema,
  wireReadPartSchema,
  CommandFailure,
  dataRequestSchema,
  FILL_CHANGED_MAX,
  TABULAR_LINES_MAX,
  readQuerySchema,
  runtimeCatalogSchema,
  type CommandError,
  type ReadQuery,
  type RuntimeCatalog,
} from "simetra/model"
import { buildRuntimeCatalog } from "simetra/compiler"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { uuid } from "../../compiler/__tests__/helpers"
import {
  MEMBER_FILE,
  compileRights,
  policyDomain,
  refAttribute,
  tenantSelfService,
} from "../../compiler/__tests__/fixtures/rights"
import { prepareInput } from "../phase"
import {
  UNION_DISCRIMINATORS,
  decidingIssue,
  issueReason,
  prepareRead,
} from "../read"
import { PREPARE, ID, catalog, commandObject, rootCatalog } from "./fixtures"
import { CLIENT, ORGANIZATION } from "./harness"

const refusalOf = (
  input: unknown,
  on: RuntimeCatalog = rootCatalog
): CommandError | undefined => {
  try {
    prepareInput(on, input, PREPARE)
  } catch (e) {
    if (e instanceof CommandFailure) return e.error
    throw e
  }
  return undefined
}

const create = { action: "create", object: CLIENT, values: { code: "A" } }
const overLimit = (object: unknown) => ({
  action: "create",
  object,
  tabularSections: {
    lines: Array.from({ length: TABULAR_LINES_MAX + 1 }, () => ({})),
  },
})
const once = () => {
  let read = false
  return {
    get() {
      if (read) throw new Error("second read")
      read = true
      return ORGANIZATION
    },
  }
}
const tooLarge = (object?: CommandError["object"]): CommandError => ({
  code: "command.invalid",
  reason: "tabular-too-large",
  path: "lines",
  pathKind: "attribute",
  ...(object === undefined ? {} : { object }),
})

/**
 * Причина межі зі схеми доходить до `command.invalid`; шлях ТЧ — логічне ім'я
 * без префікса й індексу пакета, `object` — з операції, що відмовила, лише
 * коли каталог його знає.
 */
describe("prepareInput reasons", () => {
  it.each<[string, unknown, CommandError]>([
    [
      "a batch over BATCH_MAX has no path",
      Array(BATCH_MAX + 1).fill(create),
      { code: "command.invalid", reason: "batch-too-large" },
    ],
    [
      "an over-limit section of a single operation",
      overLimit(ORGANIZATION),
      tooLarge(ORGANIZATION),
    ],
    [
      "an over-limit section of the second operation of a batch",
      [create, overLimit(ORGANIZATION)],
      tooLarge(ORGANIZATION),
    ],
    [
      "an object outside the catalog is not echoed",
      [create, overLimit({ kind: "Catalog", name: "Nowhere" })],
      tooLarge(),
    ],
    [
      "a malformed object is not echoed",
      [create, overLimit({ kind: "Catalog", name: 1 })],
      tooLarge(),
    ],
    [
      // Схема читає вхід раніше: геттер, що кидає одразу, — інша відмова.
      "an object behind a getter that throws on a second read is not echoed",
      [create, Object.defineProperty(overLimit(undefined), "object", once())],
      tooLarge(),
    ],
  ])("%s", (_, input, error) => {
    expect(refusalOf(input)).toEqual(error)
  })
})

describe("issueReason", () => {
  const issue = (reason?: string): z.core.$ZodIssue => ({
    code: "custom",
    path: [],
    message: "x",
    ...(reason === undefined ? {} : { params: { reason } }),
  })

  it.each<[string, z.core.$ZodIssue[], string | undefined]>([
    ["no issue carries a reason", [issue()], undefined],
    [
      "the reason of a later issue",
      [issue(), issue("batch-too-large")],
      "batch-too-large",
    ],
  ])("%s", (_, issues, reason) => {
    expect(issueReason(new z.ZodError(issues))).toBe(reason)
  })
})

describe("issueReason over the data envelope", () => {
  const OBJECT = "11111111-1111-4111-8111-111111111111"
  const SECTION = "22222222-2222-4222-8222-222222222222"
  const op = { action: "create", object: OBJECT }
  const run = (body: object) => ({
    subject: "s",
    request: { type: "run", ...body },
  })

  const fill = (body: object) => ({
    subject: "s",
    request: {
      type: "fill",
      object: OBJECT,
      target: { new: true },
      cause: { type: "new" },
      values: {},
      ...body,
    },
  })

  it.each<[string, unknown, string | undefined, (string | number)[]]>([
    [
      "a read without parts",
      { subject: "s", request: { type: "read", items: [] } },
      undefined,
      ["request", "items"],
    ],
    [
      "a batch over BATCH_MAX",
      run({ batch: Array.from({ length: BATCH_MAX + 1 }, () => op) }),
      "batch-too-large",
      ["request", "batch"],
    ],
    [
      "a section over TABULAR_LINES_MAX inside operation",
      run({
        operation: {
          ...op,
          tabularSections: {
            [SECTION]: Array.from(
              { length: TABULAR_LINES_MAX + 1 },
              () => ({})
            ),
          },
        },
      }),
      "tabular-too-large",
      ["request", "operation", "tabularSections", SECTION],
    ],
    [
      "operation and batch together",
      run({ operation: op, batch: [op] }),
      undefined,
      ["request", "batch"],
    ],
    [
      // Гілка `operation` забороняє наявний `batch` (`never`): її відсутня
      // `operation` не ховає відмови самої операції пакета.
      "a batch with a bad operation",
      run({ batch: [{ action: "delete", object: OBJECT, id: ID }] }),
      undefined,
      ["request", "batch", 0, "expectedVersion"],
    ],
    [
      "neither operation nor batch",
      run({}),
      undefined,
      ["request", "operation"],
    ],
    [
      // Ключ не рядком обриває й свою гілку: без розрізнювача відмова назвала б
      // `new`, якого відправник не мав на увазі.
      "a fill of an existing row with a bad key",
      fill({ target: { id: 5 } }),
      undefined,
      ["request", "target", "id"],
    ],
    [
      "a fill of a new record with a bad scope",
      fill({ target: { new: true, scope: "no" } }),
      undefined,
      ["request", "target", "scope"],
    ],
    [
      "a fill over FILL_CHANGED_MAX with a bad target beside it",
      fill({
        target: { id: "no" },
        cause: {
          type: "change",
          changed: Array.from({ length: FILL_CHANGED_MAX + 1 }, () => ({
            attribute: "a",
          })),
        },
      }),
      "payload-too-large",
      ["request", "cause", "changed"],
    ],
  ])("%s", (_, input, reason, path) => {
    const result = dataRequestSchema.safeParse(input)
    expect(result.success).toBe(false)
    if (result.success) return
    expect(issueReason(result.error)).toBe(reason)
    const issue = decidingIssue(result.error)
    expect(issue?.path).toEqual(path)
    expect(issue?.code).not.toBe("invalid_union")
  })

  // Об'єднання з оголошеним розрізнювачем гілок не пробує: листок — воно саме.
  it("a fill with an unknown cause names the type of the cause", () => {
    const result = dataRequestSchema.safeParse(
      fill({ cause: { type: "copy" } })
    )
    expect(result.success).toBe(false)
    expect(decidingIssue(result.error!)?.path).toEqual([
      "request",
      "cause",
      "type",
    ])
  })

  it("picks the first limit reason in branch order, over an earlier plain one", () => {
    const issue = (reason?: string): z.core.$ZodIssue => ({
      code: "custom",
      path: [],
      message: "x",
      ...(reason === undefined ? {} : { params: { reason } }),
    })
    const union: z.core.$ZodIssue = {
      code: "invalid_union",
      path: [],
      message: "u",
      errors: [
        [issue("custom-reason")],
        [issue("tabular-too-large")],
        [issue("batch-too-large")],
      ],
    }
    expect(issueReason(new z.ZodError([union]))).toBe("tabular-too-large")
  })

  // Страж: гілку об'єднання відкидає лише хибний літерал ключа з явного
  // переліку розрізнювачів; новий літерал під іншим ключем вибору не міняє.
  it.each<[string, string, (string | number)[]]>([
    ["the discriminator type", "type", ["other"]],
    ["a literal under another key", "kind", ["kind"]],
  ])("a branch failing on %s", (_, key, path) => {
    const wrong: z.core.$ZodIssue = {
      code: "invalid_value",
      values: ["x"],
      path: [key],
      message: "literal",
    }
    const own: z.core.$ZodIssue = {
      code: "custom",
      path: ["other"],
      message: "own",
    }
    const union: z.core.$ZodIssue = {
      code: "invalid_union",
      path: [],
      message: "u",
      errors: [[wrong], [own]],
    }
    expect(decidingIssue(new z.ZodError([union]))?.path).toEqual(path)
  })

  // Страж зв'язку перелічу зі схемами: обходить схеми, чиї помилки проходять
  // через `decidingIssue`, і збирає ключі з літералом у гілках кожного
  // об'єднання. Новий ключ-розрізнювач поза `UNION_DISCRIMINATORS` валить тест.
  it("every literal key of a union branch is a listed discriminator", () => {
    const found = literalKeysOfUnions([
      dataRequestSchema,
      wireReadPartSchema,
      readQuerySchema,
      operationSchema,
      batchSchema,
    ])
    expect(found.size).toBeGreaterThan(0)
    for (const key of found)
      expect(UNION_DISCRIMINATORS.has(key), key).toBe(true)
  })

  it("the walker finds a literal key of a new union branch", () => {
    const schema = z.union([
      z.strictObject({ kind: z.literal("a") }),
      z.strictObject({ kind: z.literal("b") }),
    ])
    expect([...literalKeysOfUnions([schema])]).toEqual(["kind"])
  })

  it("does not treat the client-only reason disposed as a limit reason", () => {
    const issue = (reason: string): z.core.$ZodIssue => ({
      code: "custom",
      path: [],
      message: "x",
      params: { reason },
    })
    const error = new z.ZodError([issue("disposed"), issue("batch-too-large")])
    expect(issueReason(error)).toBe("batch-too-large")
    const onlyDisposed = new z.ZodError([issue("plain"), issue("disposed")])
    const picked = decidingIssue(onlyDisposed)
    expect(picked && issueReason(new z.ZodError([picked]))).toBe("plain")
  })
})

type Def = { type?: string; [key: string]: unknown }
const defOf = (schema: unknown): Def =>
  (schema as { _zod: { def: Def } })._zod.def

/** Ключі з `z.literal` у гілках-об'єктах кожного `z.union` (не `discriminatedUnion`). */
function literalKeysOfUnions(roots: unknown[]): Set<string> {
  const keys = new Set<string>()
  const seen = new Set<unknown>()
  // Об'єднання після препроцесора (`z.preprocess(…, z.union(…))`, форми
  // читання): гілку обирає препроцесор за ключами, а відмова препроцесора
  // перериває розбір, тож помилок гілок такого об'єднання `leavesOf` не бачить.
  const afterPreprocess = new Set<unknown>()
  const unwrap = (schema: unknown): unknown => {
    const def = defOf(schema)
    return def.innerType ?? def.in ?? schema
  }
  const walk = (schema: unknown): void => {
    if (schema === undefined || seen.has(schema)) return
    seen.add(schema)
    const def = defOf(schema)
    // `discriminatedUnion` не вкладає помилки гілок: його issue без `errors`.
    if (def.type === "pipe" && defOf(def.in).type === "transform") {
      afterPreprocess.add(def.out)
    }
    if (
      def.type === "union" &&
      def.discriminator === undefined &&
      !afterPreprocess.has(schema)
    ) {
      for (const option of def.options as unknown[]) {
        let branch = option
        while (unwrap(branch) !== branch) branch = unwrap(branch)
        const shape = defOf(branch).shape as Record<string, unknown> | undefined
        for (const [key, value] of Object.entries(shape ?? {})) {
          let inner = value
          while (unwrap(inner) !== inner) inner = unwrap(inner)
          if (defOf(inner).type === "literal") keys.add(key)
        }
      }
    }
    for (const child of [
      def.innerType,
      def.in,
      def.out,
      def.element,
      def.valueType,
      ...((def.options as unknown[] | undefined) ?? []),
      ...Object.values(
        (def.shape as Record<string, unknown> | undefined) ?? {}
      ),
    ])
      walk(child)
  }
  for (const root of roots) walk(root)
  return keys
}

describe("prepareRead reasons", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("puts the reason and its issue path into command.invalid", () => {
    vi.spyOn(readQuerySchema, "safeParse").mockReturnValueOnce({
      success: false,
      error: new z.ZodError([
        { code: "custom", path: ["where"], message: "x" },
        {
          code: "custom",
          path: ["keys"],
          message: "x",
          params: { reason: "too-large" },
        },
      ]) as z.ZodError<ReadQuery>,
    })
    expect(prepareRead(catalog, {})).toEqual({
      error: {
        code: "command.invalid",
        reason: "too-large",
        path: "keys",
        pathKind: "structural",
      },
    })
  })
})

/**
 * `creatorMember` проходить той самий обхід T0 з `maxBytes`, що й `values`
 * (`encodeMember`): довге значення реквізиту членства — `too-large` до бази,
 * а не обрізання чи відмова ядра.
 */
describe("creatorMember maxBytes", () => {
  const MAX = 16
  let compiled: RuntimeCatalog
  beforeAll(async () => {
    const { model, diagnostics } = await compileRights(
      policyDomain(tenantSelfService(), {
        [MEMBER_FILE]: {
          attributes: [
            refAttribute(6005, "user", "user_id", {
              kind: "Catalog",
              name: "Users",
            }),
            {
              id: uuid(7590),
              name: "note",
              physicalName: "note",
              type: "Text",
              maxBytes: MAX,
            },
          ],
        },
      })
    )
    expect(diagnostics).toEqual([])
    compiled = buildRuntimeCatalog(model!)
  })
  const createRoot = (note: string) => ({
    action: "create",
    object: ORGANIZATION,
    creatorMember: { note },
  })

  // Міра — UTF-8 байти `JSON.stringify` значення: лапки входять у межу.
  it("accepts a note at maxBytes", () => {
    expect(refusalOf(createRoot("a".repeat(MAX - 2)), compiled)).toBeUndefined()
  })

  it("refuses a note over maxBytes as too-large on its member path", () => {
    expect(refusalOf(createRoot("a".repeat(MAX - 1)), compiled)).toEqual({
      code: "command.invalid",
      reason: "too-large",
      path: "creatorMember.note",
      pathKind: "creatorMember",
      object: ORGANIZATION,
    })
  })
})

/**
 * База CAS за полями (спека П4 §6.4, §6.6 «Вхід»): та сама перевірка значень за
 * каталогом, що й `values`, з шляхом під `expectedValues`, і форма T0 — набір
 * ключів дорівнює набору `values`, без ТЧ — до бази.
 */
describe("expectedValues of an update", () => {
  const NOTE = { kind: "Catalog" as const, name: "Note" }
  const MAX = 8
  const noteCatalog: RuntimeCatalog = runtimeCatalogSchema.parse({
    format: 1,
    sortLanguage: "en-US",
    timezone: "UTC",
    platformVersion: "0.0.0-test",
    scopeKinds: false,
    snapshotHash: "hash-1",
    objects: [
      commandObject({
        name: "Note",
        table: "note",
        attributes: [
          {
            name: "text",
            column: "text_col",
            pgType: "text",
            castType: "text",
            type: "Text",
            required: false,
            insert: true,
            update: true,
            maxBytes: MAX,
          },
        ],
      }),
    ],
  })
  const update = (extra: object, object: object = CLIENT) => ({
    action: "update",
    object,
    id: ID,
    expectedVersion: 2,
    ...extra,
  })

  it("accepts base values of the changed fields", () => {
    expect(
      refusalOf(
        update({ values: { code: "B" }, expectedValues: { code: "A" } }),
        catalog
      )
    ).toBeUndefined()
  })

  it.each<[string, object]>([
    [
      "keys other than those of values",
      { values: { code: "B" }, expectedValues: { extra: null } },
    ],
    [
      "a key more than values",
      { values: { code: "B" }, expectedValues: { code: "A", extra: null } },
    ],
    ["an empty object", { values: {}, expectedValues: {} }],
    ["no values", { expectedValues: { code: "A" } }],
    [
      "tabular sections",
      {
        values: { code: "B" },
        expectedValues: { code: "A" },
        tabularSections: { lines: [] },
      },
    ],
  ])("refuses %s on the path expectedValues", (_, extra) => {
    expect(refusalOf(update(extra), catalog)).toMatchObject({
      code: "command.invalid",
      path: "expectedValues",
      pathKind: "structural",
    })
  })

  it("refuses a base value the catalog does not accept on its own path", () => {
    expect(
      refusalOf(
        update({ values: { code: "B" }, expectedValues: { code: 7 } }),
        catalog
      )
    ).toEqual({
      code: "command.invalid",
      path: "expectedValues.code",
      pathKind: "expectedValues",
      object: CLIENT,
    })
  })

  it("refuses a base value over maxBytes as too-large", () => {
    expect(
      refusalOf(
        update(
          { values: { text: "a" }, expectedValues: { text: "a".repeat(MAX) } },
          NOTE
        ),
        noteCatalog
      )
    ).toEqual({
      code: "command.invalid",
      reason: "too-large",
      path: "expectedValues.text",
      pathKind: "expectedValues",
      object: NOTE,
    })
  })
})
