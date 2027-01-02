import { z } from "zod"
import { describe, expect, expectTypeOf, it } from "vitest"
import {
  FILTER_OPERATORS,
  HOOK_READ_LIMITS,
  READ_LIMIT_MAX,
  TABULAR_LINES_MAX,
  filterSchema,
  knownFormAllowed,
  knownSchema,
  readQuerySchema,
  readQuerySchemaOf,
  type Filter,
  type ReadCount,
  type ReadGroups,
  type ReadQuery,
  type ReadResultOf,
  type ReadRows,
  type RegisterReadQuery,
  type ServerReadQuery,
} from "../read"

import { wireReadQuerySchema } from "../envelope"

// Шлях — від поля запиту `where`: так його побачить `prepareRead`.
const querySchema = z.strictObject({ where: filterSchema })
const pathOf = (where: unknown): string | undefined => {
  const parsed = querySchema.safeParse({ where })
  return parsed.success ? undefined : parsed.error.issues[0]!.path.join(".")
}

const leaf = (value: unknown = "x"): Filter => ({
  attribute: "code",
  op: "eq",
  value,
})
const nested = (depth: number): Filter =>
  depth === 1 ? leaf() : { not: nested(depth - 1) }
const values = (n: number) => Array.from({ length: n }, (_, i) => i)

describe("filterSchema", () => {
  it.each<[string, unknown]>([
    ...FILTER_OPERATORS.map((op): [string, unknown] => [
      op,
      op === "isNull"
        ? { attribute: "code", op }
        : { attribute: "code", op, value: op === "in" ? ["a"] : "a" },
    ]),
    ["and of conditions", { and: [leaf(), leaf()] }],
    ["or under not", { not: { or: [leaf(), leaf()] } }],
    ["depth 8", nested(8)],
    ["64 nodes", { and: values(63).map(() => leaf()) }],
    ["in with 200 values", { attribute: "code", op: "in", value: values(200) }],
  ])("accepts %s", (_, where) => {
    expect(pathOf(where)).toBeUndefined()
  })

  it.each<[string, unknown, string]>([
    ["depth 9", nested(9), "where"],
    ["65 nodes", { and: values(64).map(() => leaf()) }, "where"],
    // Межу перевіряють усі ключі вузла: інакше глибина під другим ключем
    // доходила б до рекурсії Zod і давала RangeError замість відмови.
    ["deep or beside and", { and: [leaf()], or: [nested(5000)] }, "where"],
    ["deep not beside and", { and: [leaf()], not: nested(5000) }, "where"],
    ["an empty and", { and: [] }, "where.and"],
    ["an empty or", { or: [] }, "where.or"],
    [
      "in with 201 values",
      { attribute: "code", op: "in", value: values(201) },
      "where.value",
    ],
    ["an empty in", { attribute: "code", op: "in", value: [] }, "where.value"],
    [
      "in without an array",
      { attribute: "code", op: "in", value: "a" },
      "where.value",
    ],
    [
      "isNull with a value",
      { attribute: "code", op: "isNull", value: 1 },
      "where.value",
    ],
    ["eq without a value", { attribute: "code", op: "eq" }, "where.value"],
    ["an unknown node", { and: [leaf(), { search: "x" }] }, "where.and.1"],
    [
      "an unknown operator",
      { attribute: "code", op: "like", value: "a" },
      "where.op",
    ],
    [
      "a nested unknown operator",
      { not: { attribute: "code", op: "like" } },
      "where.not.op",
    ],
    ["an extra key", { attribute: "code", op: "eq", value: 1, x: 1 }, "where"],
    ["a non-object node", { or: [leaf(), 5] }, "where.or.1"],
  ])("rejects %s at its node", (_, where, path) => {
    expect(pathOf(where)).toBe(path)
  })
})

describe("isHidden in where", () => {
  const object = { kind: "Catalog", name: "Order" }
  const register = { kind: "AccumulationRegister", name: "Stock" }
  const hidden = { attribute: "a/b", op: "isHidden" }
  const where = { or: [leaf(), { not: hidden }] }
  const AT = "where.or.1.not.op"
  const list = { object, limit: 10 }
  // Форма передачі бере ті самі схеми, лише об'єкт у неї — UUID.
  const WIRE = "00000000-0000-4000-8000-000000000001"

  it("is not an operator of a condition a person or a report writes", () => {
    expect(FILTER_OPERATORS).not.toContain("isHidden")
  })

  it.each<[string, object]>([
    ["a list", list],
    ["a count", { object, count: true }],
  ])("is a leaf of %s", (_, form) => {
    const query = { ...form, where }
    expect(readQuerySchema.safeParse(query).data).toEqual(query)
    const wire = { ...query, object: WIRE }
    expect(wireReadQuerySchema.safeParse(wire).data).toEqual(wire)
  })

  it.each<[string, object]>([
    ["groups", { object, groupBy: [] }],
    ["a section page", { object, tabularSection: "lines", limit: 10 }],
    ["a section count", { object, tabularSection: "lines", count: true }],
    ["a register page", { register, source: "movements", limit: 10 }],
    ["a register count", { register, source: "movements", count: true }],
    ["register groups", { register, source: "movements", groupBy: [] }],
  ])("%s refuses it at its operator", (_, form) => {
    const parsed = readQuerySchema.safeParse({ ...form, where })
    expect(parsed.error?.issues[0]?.path.join(".")).toBe(AT)
    expect(readQuerySchema.safeParse({ ...form, where: leaf() }).success).toBe(
      true
    )
  })

  it("the filter of everything else refuses it", () => {
    expect(pathOf(where)).toBe(AT)
  })

  it("takes no value, and an unknown operator stays refused", () => {
    const refusedAt = (one: object) =>
      readQuerySchema
        .safeParse({ ...list, where: one })
        .error?.issues[0]?.path.join(".")
    expect(refusedAt({ ...hidden, value: 1 })).toBe("where.value")
    expect(refusedAt({ attribute: "a", op: "like" })).toBe("where.op")
  })

  it("the input schema of a tool does not offer it", () => {
    expect(JSON.stringify(z.toJSONSchema(readQuerySchema))).not.toContain(
      "isHidden"
    )
  })
})

describe("knownSchema", () => {
  const EPOCH = "0123456789abcdef".repeat(4)
  const key = (i: number) =>
    `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`
  const KEY = key(1)
  // Ключ з літерами: на ключі з одних цифр регістр нічого не змінює.
  const LETTERS = "abcdefab-cdef-4abc-8def-abcdefabcdef"
  const known = (fields: Record<string, unknown> = {}) => ({
    epoch: EPOCH,
    keys: [KEY],
    versions: ["1"],
    ...fields,
  })
  const many = (n: number) => ({
    keys: Array.from({ length: n }, (_, i) => key(i)),
    versions: Array.from({ length: n }, () => "1"),
  })
  const pathOf = (value: unknown): string | undefined => {
    const parsed = knownSchema.safeParse(value)
    return parsed.success ? undefined : parsed.error.issues[0]!.path.join(".")
  }

  it.each<[string, unknown]>([
    ["one key", known()],
    [`${READ_LIMIT_MAX} keys`, known(many(READ_LIMIT_MAX))],
    ["no keys", known({ keys: [], versions: [] })],
    ["the largest safe version", known({ versions: ["9007199254740991"] })],
    ["a key in upper case", known({ keys: [LETTERS.toUpperCase()] })],
  ])("accepts %s", (_, value) => {
    expect(pathOf(value)).toBeUndefined()
  })

  it.each<[string, unknown, string]>([
    ["a short epoch", known({ epoch: EPOCH.slice(1) }), "epoch"],
    ["an upper-case epoch", known({ epoch: EPOCH.toUpperCase() }), "epoch"],
    ["a null epoch", known({ epoch: null }), "epoch"],
    ["a key that is not a UUID", known({ keys: ["k"] }), "keys.0"],
    [
      "a repeated key",
      known({ keys: [KEY, key(2), KEY], versions: ["1", "1", "1"] }),
      "keys.2",
    ],
    // Postgres рівняє UUID без регістру: інакше два записи одного рядка.
    [
      "a key repeated in another case",
      known({
        keys: [LETTERS, LETTERS.toUpperCase()],
        versions: ["1", "1"],
      }),
      "keys.1",
    ],
    ["more versions than keys", known({ versions: ["1", "2"] }), "versions"],
    [`${READ_LIMIT_MAX + 1} keys`, known(many(READ_LIMIT_MAX + 1)), "keys"],
    ["version 0", known({ versions: ["0"] }), "versions.0"],
    ["a negative version", known({ versions: ["-1"] }), "versions.0"],
    [
      "a version with a leading zero",
      known({ versions: ["01"] }),
      "versions.0",
    ],
    ["a fractional version", known({ versions: ["1.5"] }), "versions.0"],
    [
      "a version past 2^53 - 1",
      known({ versions: ["9007199254740992"] }),
      "versions.0",
    ],
    ["a version that is a number", known({ versions: [1] }), "versions.0"],
    ["an extra field", known({ more: true }), ""],
  ])("rejects %s", (_, value, path) => {
    expect(pathOf(value)).toBe(path)
  })
})

describe("values by keys", () => {
  const key = (n: number) =>
    `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`
  const paths = (n: number) => values(n).map((i) => `client.a${i}`)
  const parse = (query: object) =>
    readQuerySchema.safeParse({
      object: { kind: "Catalog", name: "Deal" },
      ...query,
    })

  it("takes 200 keys and 32 fields", () => {
    const query = { keys: values(200).map(key), values: paths(32) }
    expect(parse(query).success).toBe(true)
  })

  it.each<[string, object, string]>([
    ["no keys", { values: ["a.b"] }, "keys"],
    ["no values", { keys: [key(1)] }, "values"],
    ["an empty list of keys", { keys: [], values: ["a.b"] }, "keys"],
    ["an empty list of values", { keys: [key(1)], values: [] }, "values"],
    ["201 keys", { keys: values(201).map(key), values: ["a.b"] }, "keys"],
    ["a key that is no uuid", { keys: ["1"], values: ["a.b"] }, "keys.0"],
    [
      "a key repeated in another case",
      { keys: [key(1), key(1).toUpperCase()], values: ["a.b"] },
      "keys.1",
    ],
    [
      "a repeated field",
      { keys: [key(1)], values: ["a.b", "a.c", "a.b"] },
      "values.2",
    ],
    ["a limit", { keys: [key(1)], values: ["a.b"], limit: 1 }, ""],
    ["a card", { id: key(1), keys: [key(1)], values: ["a.b"] }, ""],
  ])("refuses %s", (_, query, path) => {
    const issues = parse(query).error?.issues
    expect(issues?.map((issue) => issue.path.join("."))).toEqual([path])
  })

  it("names the reason of a field over the limit, at its place", () => {
    const { error } = parse({ keys: [key(1)], values: paths(33) })
    expect(error?.issues).toMatchObject([
      { path: ["values", 32], params: { reason: "list-values-too-many" } },
    ])
  })
})

describe("knownFormAllowed", () => {
  const ID = "11111111-1111-4111-8111-111111111111"
  it.each<[string, boolean, Record<string, unknown>]>([
    ["a list", true, { limit: 1 }],
    ["a card", true, { id: ID }],
    ["a count", false, { count: true }],
    ["a section page", false, { tabularSection: "s", limit: 1 }],
    ["the lines of one owner", false, { tabularSection: "s", owner: ID }],
    ["a card with sections", false, { id: ID, tabularSections: true }],
    ["a card with include", true, { id: ID, include: ["org"] }],
    ["a list with include", true, { limit: 1, include: ["org"] }],
    [
      "a register page",
      false,
      { register: { kind: "AccumulationRegister", name: "R" }, limit: 1 },
    ],
    [
      "a register count",
      false,
      { register: { kind: "AccumulationRegister", name: "R" }, count: true },
    ],
    ["the groups of an object", false, { groupBy: [] }],
    ["values by keys", false, { keys: [ID], values: ["a.b"] }],
    ["keys without values", false, { keys: [ID] }],
    ["values without keys", false, { values: ["a.b"] }],
    [
      "the groups of a register",
      false,
      { register: { kind: "AccumulationRegister", name: "R" }, groupBy: [] },
    ],
  ])("%s -> %s", (_, allowed, query) => {
    expect(knownFormAllowed(query)).toBe(allowed)
  })
})

describe("register read forms", () => {
  const register = { kind: "AccumulationRegister", name: "Stock" }
  const DOC = "11111111-1111-4111-8111-111111111111"
  const page = (source: unknown, extra: object = {}) => ({
    register,
    source,
    limit: 10,
    ...extra,
  })
  const failure = (query: unknown) => {
    const parsed = readQuerySchema.safeParse(query)
    expect(parsed.success).toBe(false)
    return parsed.error?.issues[0]
  }

  it.each<[string, unknown]>([
    ["movements page", page("movements")],
    [
      "movements page with where, orderBy and offset",
      page("movements", {
        where: { attribute: "quantity", op: "gt", value: 0 },
        orderBy: [{ attribute: "period", direction: "desc" }],
        offset: 5,
      }),
    ],
    ["movements count", { register, source: "movements", count: true }],
    ["records page", page("records")],
    ["records count", { register, source: "records", count: true }],
    ["records groups", { register, source: "records", groupBy: [] }],
    ["balance without parameters", page({ virtualTable: "balance" })],
    [
      "balance with at, recorder and inclusive",
      page({
        virtualTable: "balance",
        at: "2026-03-01T10:00:00+02:00",
        recorder: { object: { kind: "Document", name: "Receipt" }, id: DOC },
        inclusive: true,
      }),
    ],
    [
      "balanceAndTurnovers with a closed range",
      page({
        virtualTable: "balanceAndTurnovers",
        from: "2026-01-01T00:00:00Z",
        to: "2026-02-01T00:00:00.5Z",
      }),
    ],
    [
      "turnovers with open bounds",
      page({ virtualTable: "turnovers", from: null, to: null }),
    ],
    [
      "turnoversByPeriod by document",
      page({
        virtualTable: "turnoversByPeriod",
        from: null,
        to: "2026-02-01T00:00:00Z",
        periodicity: "recorder",
      }),
    ],
    [
      "turnovers count",
      {
        register,
        source: { virtualTable: "turnovers", from: null, to: null },
        count: true,
      },
    ],
  ])("accepts %s", (_, query) => {
    expect(readQuerySchema.safeParse(query).success).toBe(true)
  })

  const at = "2026-03-01T10:00:00Z"
  const recorder = { object: { kind: "Document", name: "Receipt" }, id: DOC }
  // Межа за документом — одне правило для залишку й зрізу
  const BOUNDED = ["balance", "sliceLast"] as const
  it.each<[string, object]>([
    ["nothing", {}],
    ["a moment alone", { at }],
    ["a document at its moment", { at, recorder }],
    ["its own movements left out", { at, recorder, inclusive: false }],
  ])("accepts a balance and a slice bounded by %s", (_, fields) => {
    for (const virtualTable of BOUNDED) {
      const query = page({ virtualTable, ...fields })
      expect(readQuerySchema.safeParse(query).data).toEqual(query)
    }
  })

  // Функція віртуальної таблиці ці поля мовчки ігнорує: без відмови запит
  // дістав би інший залишок. Правило — про наявність поля, тож `false` теж.
  it.each<[string, object, string]>([
    ["recorder without at", { recorder }, "recorder"],
    [
      "recorder and inclusive without at",
      { recorder, inclusive: true },
      "recorder",
    ],
    [
      "inclusive without recorder, with at",
      { at, inclusive: true },
      "inclusive",
    ],
    ["inclusive alone", { inclusive: true }, "inclusive"],
    ["inclusive: false alone", { inclusive: false }, "inclusive"],
  ])("refuses a balance and a slice with %s", (_, fields, name) => {
    for (const virtualTable of BOUNDED)
      expect(failure(page({ virtualTable, ...fields }))?.path).toEqual([
        "source",
        name,
      ])
  })

  it.each<[string, object, PropertyKey[]]>([
    ["a moment without a zone", { at: "2026-03-01" }, ["source", "at"]],
    ["a null moment", { at: null }, ["source", "at"]],
    ["a parameter of another virtual table", { from: null }, ["source"]],
  ])("refuses sliceLast with %s", (_, fields, path) => {
    expect(
      failure(page({ virtualTable: "sliceLast", ...fields }))?.path
    ).toEqual(path)
  })

  it("refuses an unknown virtual table at its path", () => {
    expect(failure(page({ virtualTable: "slice" }))).toMatchObject({
      path: ["source", "virtualTable"],
      message: expect.stringMatching(
        /^read\.virtual-table-unknown: .*"records"/
      ),
    })
    expect(failure(page({ at: "2026-03-01T10:00:00Z" }))?.path).toEqual([
      "source",
      "virtualTable",
    ])
  })

  it.each(["totals", "record", null])(
    "refuses the source %j, which is neither a table nor an object",
    (source) => {
      expect(failure(page(source))).toMatchObject({
        path: ["source"],
        message: expect.stringMatching(/^read\.source-unknown: .*"records"/),
      })
    }
  )

  it.each(["2026-03-01", "2026-03-01T10:00:00", "2026-02-31T10:00:00Z", "x"])(
    "refuses at %s without a zone or a real day",
    (at) => {
      expect(failure(page({ virtualTable: "balance", at }))?.path).toEqual([
        "source",
        "at",
      ])
    }
  )

  it("refuses from and to without a value, null is open", () => {
    const range = { virtualTable: "turnovers" as const }
    expect(failure(page({ ...range, to: null }))?.path).toEqual([
      "source",
      "from",
    ])
    expect(failure(page({ ...range, from: null }))?.path).toEqual([
      "source",
      "to",
    ])
    expect(
      failure(page({ ...range, from: undefined, to: null }))?.path
    ).toEqual(["source", "from"])
    expect(
      failure(page({ ...range, from: "2026-01-01", to: null }))?.path
    ).toEqual(["source", "from"])
  })

  it.each([undefined, null, "week", "Month"])(
    "refuses periodicity %s by its code",
    (periodicity) => {
      const refused = failure(
        page({
          virtualTable: "turnoversByPeriod",
          from: null,
          to: null,
          periodicity,
        })
      )
      expect(refused?.path).toEqual(["source", "periodicity"])
      expect(refused?.message).toMatch(/^read\.periodicity-unknown: /)
    }
  )

  it("refuses parameters of another virtual table", () => {
    expect(
      failure(
        page({ virtualTable: "turnovers", from: null, to: null, at: "x" })
      )?.path
    ).toEqual(["source"])
    expect(
      failure(page({ virtualTable: "balance", from: null }))?.path
    ).toEqual(["source"])
  })

  it.each<[string, object]>([
    ["id", { id: DOC }],
    ["include", { include: ["org"] }],
    ["tabularSection", { tabularSection: "lines" }],
    ["tabularSections", { tabularSections: true }],
    ["object", { object: register }],
  ])("refuses %s in a register form", (name, extra) => {
    // Зайвий ключ строгої форми — відмова на корені запиту, що називає ключ.
    const issue = failure(page("movements", extra))
    expect(issue?.path).toEqual([])
    expect(issue?.message).toContain(`"${name}"`)
  })

  it("keeps the path of a register form refusal", () => {
    expect(failure(page("movements", { limit: 0 }))?.path).toEqual(["limit"])
    expect(failure({ register, source: "movements" })?.path).toEqual(["limit"])
  })

  it("does not take a register form for an object form", () => {
    const parsed = readQuerySchema.safeParse({
      object: register,
      limit: 1,
      register,
    })
    expect(parsed.success).toBe(false)
  })

  it("types the forms from one schema", () => {
    expectTypeOf<
      ReadQuery | RegisterReadQuery
    >().toEqualTypeOf<ServerReadQuery>()
    // `not.toHaveProperty` на об'єднанні проходить завжди; порожнє
    // перетинання з формами регістра — справжня перевірка вузького типу.
    expectTypeOf<Extract<ReadQuery, { register: unknown }>>().toBeNever()
    expectTypeOf<RegisterReadQuery>().not.toBeNever()
  })
})

describe("groups read forms", () => {
  const object = { kind: "Catalog", name: "Task" }
  const register = { kind: "AccumulationRegister", name: "Stock" }
  const ID = "11111111-1111-4111-8111-111111111111"
  const by = (...names: string[]) => names.map((attribute) => ({ attribute }))
  const names = (n: number) => values(n).map((i) => `a${i}`)

  describe.each<[string, object]>([
    ["an object", { object }],
    ["a register", { register, source: "movements" }],
  ])("of %s", (_, target) => {
    const groups = (extra: object) => ({ ...target, ...extra })
    const failure = (extra: object) =>
      readQuerySchema.safeParse(groups(extra)).error?.issues[0]

    it.each<[string, object]>([
      ["an empty groupBy", { groupBy: [] }],
      ["4 attributes", { groupBy: by(...names(4)) }],
      ["16 sums", { groupBy: [], sum: names(16) }],
      ["one name grouped and summed", { groupBy: by("a"), sum: ["a"] }],
      ["where", { groupBy: by("a"), where: leaf() }],
    ])("accepts %s", (_, extra) => {
      expect(readQuerySchema.safeParse(groups(extra)).data).toEqual(
        groups(extra)
      )
    })

    it.each<[string, object, PropertyKey[]]>([
      ["5 attributes", { groupBy: by(...names(5)) }, ["groupBy"]],
      [
        "a repeated attribute",
        { groupBy: by("a", "b", "a") },
        ["groupBy", 2, "attribute"],
      ],
      ["an attribute as a bare name", { groupBy: ["a"] }, ["groupBy", 0]],
      ["an empty sum", { groupBy: [], sum: [] }, ["sum"]],
      ["17 sums", { groupBy: [], sum: names(17) }, ["sum"]],
      ["a repeated sum", { groupBy: [], sum: ["a", "b", "a"] }, ["sum", 2]],
      ["a bad where", { groupBy: [], where: { and: [] } }, ["where", "and"]],
    ])("refuses %s at its path", (_, extra, path) => {
      expect(failure(extra)?.path).toEqual(path)
    })

    // Форму обирає `groupBy`, тож відмова називає зайвим сам чужий ключ.
    it.each<[string, unknown]>([
      ["limit", 10],
      ["offset", 0],
      ["orderBy", [{ attribute: "a", direction: "asc" }]],
      ["include", ["a"]],
      ["count", true],
      ["id", ID],
      ["tabularSection", "lines"],
    ])("refuses the extra key %s by its name", (key, value) => {
      const issue = failure({ groupBy: [], [key]: value })
      expect(issue?.path).toEqual([])
      expect(issue?.message).toContain(`"${key}"`)
    })
  })

  it("type the result by the form", () => {
    type Page = { object: ReadQuery["object"]; limit: number }
    type Count = { object: ReadQuery["object"]; count: true }
    type Groups = { object: ReadQuery["object"]; groupBy: [] }
    expectTypeOf<ReadResultOf<Groups>>().toEqualTypeOf<ReadGroups>()
    expectTypeOf<ReadResultOf<Count>>().toEqualTypeOf<ReadCount>()
    expectTypeOf<ReadResultOf<Page>>().toEqualTypeOf<ReadRows>()
    expectTypeOf<
      ReadResultOf<Extract<RegisterReadQuery, { groupBy: unknown }>>
    >().toEqualTypeOf<ReadGroups>()
  })
})

describe("межі читання дає вхід", () => {
  const hook = readQuerySchemaOf(HOOK_READ_LIMITS)
  const object = { kind: "Catalog", name: "Product" }
  const register = { kind: "InformationRegister", name: "Prices" }
  const lines = values(TABULAR_LINES_MAX)
  const wide = (n: number) => ({
    where: { attribute: "product", op: "in", value: [...lines, ...values(n)] },
    limit: TABULAR_LINES_MAX,
  })
  const forms: [string, Record<string, unknown>][] = [
    ["a page of an object", { object }],
    ["a page of lines", { object, tabularSection: "lines" }],
    ["a page of a register", { register, source: "records" }],
  ]

  it.each(forms)("хук бере стільки, скільки рядків у ТЧ: %s", (_, form) => {
    expect(hook.safeParse({ ...form, ...wide(0) }).success).toBe(true)
    const refused = hook.safeParse({ ...form, ...wide(1) })
    expect(refused.error?.issues[0]).toMatchObject({
      path: ["where", "value"],
      message: `in takes an array of 1 to ${TABULAR_LINES_MAX} values`,
    })
    const page = { ...form, limit: TABULAR_LINES_MAX + 1 }
    expect(hook.safeParse(page).error?.issues[0]?.path).toEqual(["limit"])
  })

  it.each(forms)("мережевий запит лишається при своїх: %s", (_, form) => {
    const refused = (query: object) =>
      readQuerySchema.safeParse({ ...form, limit: 1, ...query }).error
        ?.issues[0]?.path
    const where = (n: number) => ({
      where: { attribute: "product", op: "in", value: values(n) },
    })
    expect(refused(where(200))).toBeUndefined()
    expect(refused(where(201))).toEqual(["where", "value"])
    const most = "register" in form ? 2_000 : 200
    expect(refused({ limit: most })).toBeUndefined()
    expect(refused({ limit: most + 1 })).toEqual(["limit"])
  })
})
