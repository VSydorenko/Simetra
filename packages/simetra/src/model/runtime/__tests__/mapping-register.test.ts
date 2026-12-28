import { describe, expect, it } from "vitest"
import {
  wireCommandErrorSchema,
  type WireCommandError,
  type WireServerReadQuery,
} from "../envelope"
import type { CommandError } from "../errors"
import {
  catalogIndex,
  errorFromWire,
  errorToWire,
  readQueryFromWire,
  readQueryToWire,
  readResultFromWire,
  readResultToWire,
  type Mapped,
} from "../mapping"
import type { ServerReadQuery } from "../read"
import { WireDecodeError, WireEncodeError } from "../wire"
import type { CatalogEntry } from "../catalog"
import {
  RECORDER_ID,
  RECORDS_ID,
  REGISTER_ID,
  catalogEntry,
  catalogEntryAttribute,
  catalogEntryRecords,
  catalogRights,
  catalogEntryRegister,
} from "./entries"

// Регістр із трьома віртуальними таблицями: логічні імена мір відмінні від
// фізичних колонок, а міри — `BigInt` і `Numeric`, щоб втрата точності на
// дроті була видна.
const org = catalogEntryAttribute({ name: "org", column: "org_id" })
const recorder = catalogEntryAttribute({
  name: "recorder",
  column: "recorder_id",
  pair: {
    typeColumn: "recorder_type",
    targets: [{ object: { kind: "Document", name: "Doc" }, label: "doc" }],
  },
})
const hours = catalogEntryAttribute({
  name: "hours",
  column: "hours",
  type: "Numeric",
})
const count = catalogEntryAttribute({
  name: "count",
  column: "cnt",
  type: "BigInt",
})
const opening = catalogEntryAttribute({
  name: "hoursOpening",
  column: "hours_opening",
  type: "Numeric",
})
const countClosing = catalogEntryAttribute({
  name: "countClosing",
  column: "count_closing",
  type: "BigInt",
})

const register = catalogEntryRegister({
  movements: {
    columns: [org, recorder, hours, count],
    key: ["recorder_type", "recorder_id"],
  },
  virtualTables: [
    {
      kind: "balance",
      parameters: ["at", "recorder", "inclusive"],
      columns: [org, hours, count],
      key: ["org_id"],
    },
    {
      kind: "balanceAndTurnovers",
      parameters: ["from", "to"],
      columns: [org, opening, countClosing],
      key: ["org_id"],
    },
  ],
})
const STOCK = { kind: "AccumulationRegister", name: "Stock" } as const
const DOC = { kind: "Document", name: "Doc" } as const
const doc = catalogEntry({ id: RECORDER_ID, kind: "Document", name: "Doc" })
const index = catalogIndex([doc], [register])

const AT = "2026-01-05T10:00:00+02:00"
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000999"
const ROW_ID = "11111111-1111-4111-8111-111111111111"

const ok = <T>(result: Mapped<T>): T => {
  if (!result.ok) throw new Error(`not mapped: ${JSON.stringify(result)}`)
  return result.value
}

describe("register read query: readQueryToWire / readQueryFromWire", () => {
  // Кожна форма регістра: кругом без втрат, імена — фізичні колонки джерела.
  it.each<[string, ServerReadQuery, WireServerReadQuery]>([
    [
      "movements page with a filter on a pair and an order",
      {
        register: STOCK,
        source: "movements",
        where: {
          and: [
            {
              attribute: "recorder",
              op: "eq",
              value: { type: "Document.Doc", id: ROW_ID },
            },
            { attribute: "hours", op: "gt", value: "1.50" },
          ],
        },
        orderBy: [{ attribute: "hours", direction: "desc" }],
        offset: 5,
        limit: 20,
      },
      {
        register: REGISTER_ID,
        source: "movements",
        where: {
          and: [
            {
              attribute: "recorder_id",
              op: "eq",
              value: { type: "doc", id: ROW_ID },
            },
            { attribute: "hours", op: "gt", value: "1.50" },
          ],
        },
        orderBy: [{ attribute: "hours", direction: "desc" }],
        offset: 5,
        limit: 20,
      },
    ],
    [
      "movements count",
      {
        register: STOCK,
        source: "movements",
        where: { attribute: "hours", op: "gte", value: "7" },
        count: true,
      },
      {
        register: REGISTER_ID,
        source: "movements",
        where: { attribute: "hours", op: "gte", value: "7" },
        count: true,
      },
    ],
    [
      "balance with a recorder",
      {
        register: STOCK,
        source: {
          virtualTable: "balance",
          at: AT,
          recorder: { object: DOC, id: ROW_ID },
          inclusive: true,
        },
        orderBy: [{ attribute: "org", direction: "asc" }],
        limit: 10,
      },
      {
        register: REGISTER_ID,
        source: {
          virtualTable: "balance",
          at: AT,
          recorder: { object: RECORDER_ID, id: ROW_ID },
          inclusive: true,
        },
        orderBy: [{ attribute: "org_id", direction: "asc" }],
        limit: 10,
      },
    ],
    [
      "balanceAndTurnovers with an open bound, filter by a measure",
      {
        register: STOCK,
        source: { virtualTable: "balanceAndTurnovers", from: null, to: AT },
        where: { attribute: "hoursOpening", op: "lt", value: "3" },
        limit: 10,
      },
      {
        register: REGISTER_ID,
        source: { virtualTable: "balanceAndTurnovers", from: null, to: AT },
        where: { attribute: "hours_opening", op: "lt", value: "3" },
        limit: 10,
      },
    ],
    [
      "groups of movements by a pair with sums",
      {
        register: STOCK,
        source: "movements",
        groupBy: [{ attribute: "recorder" }],
        sum: ["count"],
      },
      {
        register: REGISTER_ID,
        source: "movements",
        groupBy: [{ attribute: "recorder_id" }],
        sum: ["cnt"],
      },
    ],
  ])("round-trips: %s", (_name, logical, wire) => {
    expect(ok(readQueryToWire(index, logical))).toEqual(wire)
    expect(ok(readQueryFromWire(index, wire))).toEqual(logical)
  })

  it("keeps the object forms on the narrow overload", () => {
    const query = ok(
      readQueryToWire(catalogIndex([catalogEntry()]), {
        object: { kind: "Catalog", name: "Task" },
        limit: 1,
      })
    )
    expect(query.object).toBeTypeOf("string")
  })

  // Невідоме ім'я — та сама відмова зі шляхом вузла, що й у T3; ніколи не
  // мовчазне значення.
  it.each<[string, ServerReadQuery, string]>([
    [
      "a register outside the catalog",
      {
        register: { kind: "AccumulationRegister", name: "Nope" },
        source: "movements",
        limit: 1,
      },
      "register",
    ],
    [
      "a virtual table the register does not have",
      {
        register: STOCK,
        source: { virtualTable: "turnovers", from: null, to: null },
        limit: 1,
      },
      "source.virtualTable",
    ],
    [
      "a column outside the source in where",
      {
        register: STOCK,
        source: { virtualTable: "balance" },
        where: {
          and: [
            { attribute: "org", op: "isNull" },
            { attribute: "recorder", op: "isNull" },
          ],
        },
        limit: 1,
      },
      "where.and.1.attribute",
    ],
    [
      "a column outside the source in orderBy",
      {
        register: STOCK,
        source: "movements",
        orderBy: [
          { attribute: "org", direction: "asc" },
          { attribute: "countClosing", direction: "asc" },
        ],
        limit: 1,
      },
      "orderBy.1.attribute",
    ],
    [
      "a column outside the source in groupBy",
      {
        register: STOCK,
        source: { virtualTable: "balance" },
        groupBy: [{ attribute: "org" }, { attribute: "recorder" }],
      },
      "groupBy.1.attribute",
    ],
    [
      "a column outside the source in sum",
      {
        register: STOCK,
        source: "movements",
        groupBy: [],
        sum: ["hours", "countClosing"],
      },
      "sum.1",
    ],
    [
      "a recorder document outside the catalog",
      {
        register: STOCK,
        source: {
          virtualTable: "balance",
          at: "2026-03-01T10:00:00Z",
          recorder: { object: { kind: "Document", name: "Nope" }, id: ROW_ID },
        },
        limit: 1,
      },
      "source.recorder.object",
    ],
  ])("refuses toWire: %s", (_name, logical, path) => {
    expect(readQueryToWire(index, logical)).toEqual({
      ok: false,
      invalid: { code: "command.invalid", path, pathKind: "structural" },
    })
  })

  it.each<[string, WireServerReadQuery, object]>([
    [
      "a register UUID outside the catalog",
      { register: UNKNOWN_ID, source: "movements", limit: 1 },
      { object: UNKNOWN_ID },
    ],
    [
      "a virtual table the register does not have",
      {
        register: REGISTER_ID,
        source: { virtualTable: "turnovers", from: null, to: null },
        limit: 1,
      },
      { object: REGISTER_ID, name: "turnovers" },
    ],
    [
      "a column outside the source in where",
      {
        register: REGISTER_ID,
        source: { virtualTable: "balance" },
        where: { attribute: "recorder_id", op: "isNull" },
        limit: 1,
      },
      { object: REGISTER_ID, column: "recorder_id" },
    ],
    [
      "a recorder UUID outside the catalog",
      {
        register: REGISTER_ID,
        source: {
          virtualTable: "balance",
          at: "2026-03-01T10:00:00Z",
          recorder: { object: UNKNOWN_ID, id: ROW_ID },
        },
        limit: 1,
      },
      { object: UNKNOWN_ID },
    ],
  ])("refuses fromWire: %s", (_name, wire, unknown) => {
    expect(readQueryFromWire(index, wire)).toEqual({ ok: false, unknown })
  })

  // Джерело, якого регістр не має, — та сама відмова, що й невідома віртуальна
  // таблиця: ім'я — сам рядок, шлях — `source`.
  const RATES = { kind: "InformationRegister", name: "Rates" } as const
  const both = catalogIndex([doc], [register, catalogEntryRecords()])
  it.each([
    ["records of an accumulation register", STOCK, REGISTER_ID, "records"],
    ["movements of an information register", RATES, RECORDS_ID, "movements"],
  ] as const)("refuses %s both ways", (_name, ref, id, source) => {
    expect(readQueryToWire(both, { register: ref, source, limit: 1 })).toEqual({
      ok: false,
      invalid: {
        code: "command.invalid",
        path: "source",
        pathKind: "structural",
      },
    })
    expect(readQueryFromWire(both, { register: id, source, limit: 1 })).toEqual(
      {
        ok: false,
        unknown: { object: id, name: source },
      }
    )
  })

  it("maps a records query and its rows by the record columns", () => {
    const logical: ServerReadQuery = {
      register: RATES,
      source: "records",
      where: { attribute: "region", op: "isNull" },
      orderBy: [{ attribute: "rate", direction: "desc" }],
      limit: 5,
    }
    const wire = {
      register: RECORDS_ID,
      source: "records",
      where: { attribute: "region_id", op: "isNull" },
      orderBy: [{ attribute: "rate_value", direction: "desc" }],
      limit: 5,
    }
    expect(readQueryToWire(both, logical)).toEqual({ ok: true, value: wire })
    expect(readQueryFromWire(both, wire as WireServerReadQuery)).toEqual({
      ok: true,
      value: logical,
    })
    expect(
      readResultFromWire(both, logical, {
        rows: [{ org_id: ROW_ID, region_id: null, rate_value: "1.50" }],
      })
    ).toEqual({ rows: [{ org: ROW_ID, region: null, rate: "1.50" }] })
  })

  it("does not know a register when the index was built without registers", () => {
    const plain = catalogIndex([doc])
    expect(
      readQueryToWire(plain, { register: STOCK, source: "movements", limit: 1 })
    ).toEqual({
      ok: false,
      invalid: {
        code: "command.invalid",
        path: "register",
        pathKind: "structural",
      },
    })
  })
})

describe("register read result: readResultToWire / readResultFromWire", () => {
  const BIG = 9007199254740993n

  it("round-trips a movements row, its pair as two columns", () => {
    const query: ServerReadQuery = {
      register: STOCK,
      source: "movements",
      limit: 5,
    }
    const logical = {
      org: ROW_ID,
      recorder: { type: "Document.Doc", id: ROW_ID },
      hours: "12.500",
      count: BIG,
    }
    const wire = {
      org_id: ROW_ID,
      recorder_type: "doc",
      recorder_id: ROW_ID,
      hours: "12.500",
      cnt: "9007199254740993",
    }
    expect(readResultToWire(index, query, { rows: [logical] })).toEqual({
      rows: [wire],
    })
    expect(readResultFromWire(index, query, { rows: [wire] })).toEqual({
      rows: [logical],
    })
  })

  // Мір віртуальної таблиці `bigint` > 2^53 і `numeric` зі зайвими нулями
  // доходять без втрат: інакше залишок, що його бачить користувач, брехав би.
  it("decodes a virtual table row with bigint and numeric measures without loss", () => {
    const query: ServerReadQuery = {
      register: STOCK,
      source: { virtualTable: "balanceAndTurnovers", from: null, to: AT },
      limit: 5,
    }
    const wire = {
      org_id: ROW_ID,
      hours_opening: "0.10000000000000000001",
      count_closing: "9007199254740993",
    }
    const { rows } = readResultFromWire(index, query, {
      rows: [wire],
    }) as { rows: Record<string, unknown>[] }
    expect(rows).toEqual([
      {
        org: ROW_ID,
        hoursOpening: "0.10000000000000000001",
        countClosing: BIG,
      },
    ])
    expect(readResultToWire(index, query, { rows })).toEqual({ rows: [wire] })
  })

  const groups: ServerReadQuery = {
    register: STOCK,
    source: "movements",
    groupBy: [{ attribute: "recorder" }],
    sum: ["hours", "count"],
  }
  const wireGroup = (sum: Record<string, string | null>) => ({
    groups: [
      {
        key: { recorder_type: "doc", recorder_id: ROW_ID },
        count: 3,
        sum,
      },
    ],
  })

  it("round-trips groups of a source: a numeric sum keeps its text", () => {
    const logical = {
      groups: [
        {
          key: { recorder: { type: "Document.Doc", id: ROW_ID } },
          count: 3,
          sum: { hours: "-0.10000000000000000001", count: BIG },
        },
      ],
    }
    const wire = wireGroup({
      hours: "-0.10000000000000000001",
      cnt: String(BIG),
    })
    expect(readResultToWire(index, groups, logical)).toStrictEqual(wire)
    expect(readResultFromWire(index, groups, wire)).toStrictEqual(logical)
  })

  it.each(["NaN", "Infinity", "-Infinity", "1e3", ""])(
    "refuses the numeric sum %j both ways",
    (hours) => {
      expect(() =>
        readResultFromWire(index, groups, wireGroup({ hours, cnt: "1" }))
      ).toThrow(WireDecodeError)
      expect(() =>
        readResultToWire(index, groups, {
          groups: [
            {
              key: { recorder: null },
              count: 1,
              sum: { hours, count: 1n },
            },
          ],
        })
      ).toThrow(WireEncodeError)
    }
  )

  it("passes a count and `more` and carries no included or ownerVersion", () => {
    const page: ServerReadQuery = {
      register: STOCK,
      source: "movements",
      limit: 1,
    }
    expect(
      readResultToWire(
        index,
        { register: STOCK, source: "movements", count: true },
        { count: 4, capped: true }
      )
    ).toEqual({ count: 4, capped: true })
    expect(readResultToWire(index, page, { rows: [], more: true })).toEqual({
      rows: [],
      more: true,
    })
    expect(readResultFromWire(index, page, { rows: [], more: true })).toEqual({
      rows: [],
      more: true,
    })
  })

  it("refuses a row the source columns cannot carry", () => {
    const query: ServerReadQuery = {
      register: STOCK,
      source: { virtualTable: "balance" },
      limit: 1,
    }
    expect(() =>
      readResultToWire(index, query, { rows: [{ count: 1.5 }] })
    ).toThrow(WireEncodeError)
    expect(() =>
      readResultFromWire(index, query, { rows: [{ cnt: 5 }] })
    ).toThrow(WireDecodeError)
    expect(() => readResultFromWire(index, query, { rows: [5] })).toThrow(
      WireDecodeError
    )
  })

  it("throws for a register or a virtual table the index does not know", () => {
    const lost: ServerReadQuery = {
      register: { kind: "AccumulationRegister", name: "Nope" },
      source: "movements",
      limit: 1,
    }
    expect(() => readResultToWire(index, lost, { rows: [] })).toThrow(
      WireEncodeError
    )
    expect(() =>
      readResultFromWire(
        index,
        {
          ...lost,
          register: STOCK,
          source: { virtualTable: "turnovers", from: null, to: null },
        },
        { rows: [] }
      )
    ).toThrow(WireDecodeError)
  })
})

describe("register error: errorToWire / errorFromWire", () => {
  const logical: CommandError = {
    code: "command.invalid",
    object: STOCK,
    path: "where.0.attribute",
    pathKind: "structural",
  }

  it("maps the register of a read error to its UUID and back", () => {
    const wire = errorToWire(index, logical)
    expect(wire).toEqual({
      code: "command.invalid",
      object: REGISTER_ID,
      path: "where.0.attribute",
      pathKind: "structural",
    })
    expect(errorFromWire(index, wire)).toEqual(logical)
  })
})

describe("a taken record key: errorToWire / errorFromWire", () => {
  const RATES_ID = "00000000-0000-4000-8000-000000000301"
  const RATES = { kind: "InformationRegister", name: "DocRates" } as const
  const recordKeys = [
    { register: { id: RATES_ID, ...RATES }, fields: [{ name: "title" }] },
  ]
  // Два документи пишуть у той самий регістр: у каталозі він двічі
  const writers = catalogIndex([
    catalogEntry({ recordKeys }),
    catalogEntry({
      id: "00000000-0000-4000-8000-000000000302",
      name: "Second",
      kindLabel: "second",
      recordKeys,
    }),
  ])
  const refusal: CommandError = {
    code: "command.constraint",
    kind: "unique",
    reason: "register.record-key-taken",
    // Те саме ім'я має реквізит документа: без `object` воно вказало б на нього
    attributes: ["title"],
    object: RATES,
  }

  it("keeps the register and the fields of the key both ways", () => {
    const wire = errorToWire(writers, refusal)
    expect(wire).toMatchObject({ object: RATES_ID, attributes: ["title"] })
    expect(errorFromWire(writers, wire)).toEqual(refusal)
  })

  it("the register is not a target to read", () => {
    expect(writers.targetById.has(RATES_ID)).toBe(false)
    expect(writers.registerById.has(RATES_ID)).toBe(false)
    expect(
      readQueryFromWire(writers, {
        register: RATES_ID,
        source: "records",
        limit: 1,
      } as never)
    ).toMatchObject({ ok: false })
  })
})

describe("register shortage: errorToWire / errorFromWire", () => {
  // Кожна колонка ключа має форму передачі, відмінну від логічної: пара —
  // дві колонки з міткою, перерахування — мітка, `BigInt` — текст цілого;
  // ресурс `count` лежить у колонці `cnt`.
  const place = catalogEntryAttribute({
    name: "place",
    column: "place_id",
    type: "UUID",
    pair: {
      typeColumn: "place_type",
      targets: [{ object: DOC, label: "doc" }],
    },
  })
  const batch = catalogEntryAttribute({
    name: "batch",
    column: "batch_no",
    type: "BigInt",
  })
  const grade = catalogEntryAttribute({
    name: "grade",
    column: "grade_label",
    type: "Ref",
    enumValues: [{ name: "High", label: "high" }],
  })
  const dimension = (a: typeof org) => ({ ...a, role: "dimension" as const })
  const stock = catalogEntryRegister({
    fields: [
      dimension(org),
      dimension(place),
      dimension(batch),
      dimension(grade),
      { ...count, role: "resource" },
    ],
    movements: {
      columns: [org, recorder, place, batch, grade, count],
      key: ["recorder_type", "recorder_id"],
    },
    virtualTables: [
      {
        kind: "balance",
        parameters: ["at", "recorder", "inclusive"],
        columns: [org, place, batch, grade, count],
        key: ["org_id", "place_type", "place_id", "batch_no", "grade_label"],
      },
    ],
  })
  const shortageIndex = catalogIndex([doc], [stock])

  const logical: CommandError = {
    code: "command.rejected",
    reason: "not-enough-stock",
    object: DOC,
    shortage: {
      register: STOCK,
      resource: "count",
      key: {
        org: "org-1",
        place: { type: "Document.Doc", id: ROW_ID },
        batch: 9007199254740993n,
        grade: "High",
      },
    },
  }
  const wire: WireCommandError = {
    code: "command.rejected",
    reason: "not-enough-stock",
    object: RECORDER_ID,
    shortage: {
      register: REGISTER_ID,
      resource: "cnt",
      key: {
        org_id: "org-1",
        place_type: "doc",
        place_id: ROW_ID,
        batch_no: "9007199254740993",
        grade_label: "high",
      },
    },
  }

  it("maps the register to its UUID, the resource and key to physical columns and wire values, and back", () => {
    const out = errorToWire(shortageIndex, logical)
    expect(out).toEqual(wire)
    // Сувора схема відповіді обробника пропускає `shortage`.
    expect(wireCommandErrorSchema.parse(out)).toEqual(wire)
    expect(errorFromWire(shortageIndex, out)).toEqual(logical)
  })

  it("round-trips a null dimension of the key", () => {
    const withNull = (error: CommandError | WireCommandError, column: string) =>
      ({
        ...error,
        shortage: {
          ...error.shortage!,
          key: { ...error.shortage!.key, [column]: null },
        },
      }) as never
    const out = errorToWire(shortageIndex, withNull(logical, "grade"))
    expect(out).toEqual(withNull(wire, "grade_label"))
    expect(errorFromWire(shortageIndex, out)).toEqual(
      withNull(logical, "grade")
    )
  })

  // Каталог клієнта може бути старшим за сервер (умова m4-sk): частина, яку
  // індекс не знає чи не декодує, випадає цілком, а помилка лишається
  // `command.rejected` зі своєю причиною — як невідомий об'єкт.
  const { shortage: wireShortage } = wire as Required<WireCommandError>
  it.each<[string, object]>([
    ["an unknown register", { register: UNKNOWN_ID }],
    ["a column that is no resource", { resource: "batch_no" }],
    ["an unknown resource column", { resource: "qty" }],
    [
      "a key without one of its columns",
      { key: { ...wireShortage.key, batch_no: undefined } },
    ],
    [
      "a key with a column renamed",
      { key: { ...wireShortage.key, batch_no: undefined, zzz: "1" } },
    ],
    [
      "a key with a column beyond the key",
      { key: { ...wireShortage.key, cnt: "1" } },
    ],
    [
      "a key value of the wrong form",
      { key: { ...wireShortage.key, batch_no: "1.5" } },
    ],
    [
      "an unknown enumeration label",
      { key: { ...wireShortage.key, grade_label: "low" } },
    ],
  ])("leaves out the shortage with %s", (_, change) => {
    const shortage = JSON.parse(JSON.stringify({ ...wireShortage, ...change }))
    expect(errorFromWire(shortageIndex, { ...wire, shortage })).toEqual({
      code: "command.rejected",
      reason: "not-enough-stock",
      object: DOC,
    })
  })

  it("leaves out the shortage when the index was built without registers", () => {
    expect(errorFromWire(catalogIndex([doc]), wire)).toEqual({
      code: "command.rejected",
      reason: "not-enough-stock",
      object: DOC,
    })
  })

  // Сервер: `ctx.reject` уже звірив `shortage` з каталогом, тож невідомий
  // регістр тут — дефект, і обробник віддає `command.internal`.
  it("throws for a shortage of a register the server index does not know", () => {
    expect(() => errorToWire(catalogIndex([doc]), logical)).toThrow(
      WireEncodeError
    )
  })
})

describe("register row: the marker key", () => {
  const query = { register: STOCK, source: "movements", limit: 1 } as const

  it("refuses a row with $known: a register row is never a marker", () => {
    expect(() =>
      readResultFromWire(index, query, { rows: [{ $known: 0 }] })
    ).toThrow(WireDecodeError)
  })

  it("decodes a column physically named $known", () => {
    const named = catalogEntryAttribute({ name: "flag", column: "$known" })
    const own = catalogIndex(
      [],
      [
        catalogEntryRegister({
          movements: { columns: [named], key: ["$known"] },
          virtualTables: [],
        }),
      ]
    )
    expect(
      readResultFromWire(own, query, { rows: [{ $known: "x" }] })
    ).toStrictEqual({ rows: [{ flag: "x" }] })
  })
})

describe("catalog target: one record of an object or a register", () => {
  it("is found by UUID and by <kind>.<name> in both sections", () => {
    const object = index.targetById.get(RECORDER_ID)
    expect(object).toStrictEqual({
      id: RECORDER_ID,
      ref: DOC,
      name: "Document.Doc",
      kindLabel: doc.kindLabel,
      scopeKind: doc.scopeKindId,
      signal: true,
      publicRead: undefined,
      rights: undefined,
      section: "objects",
      versionHash: doc.kernelHash,
    })
    expect(index.targetByName.get("Document.Doc")).toBe(object)

    const stock = index.targetById.get(REGISTER_ID)
    expect(stock).toStrictEqual({
      id: REGISTER_ID,
      ref: STOCK,
      name: "AccumulationRegister.Stock",
      kindLabel: register.kindLabel,
      scopeKind: register.scopeKind,
      signal: true,
      publicRead: undefined,
      rights: undefined,
      section: "registers",
      versionHash: register.readHash,
    })
    expect(index.targetByName.get("AccumulationRegister.Stock")).toBe(stock)
    const open = catalogIndex([doc], [{ ...register, publicRead: "anon" }])
    expect(open.targetById.get(REGISTER_ID)?.publicRead).toBe("anon")
    expect(index.byId.has(REGISTER_ID)).toBe(false)
  })

  // Регістр без каналу сигналу не дає: клієнт, який вважав би інакше, чекав би
  // зміни, якої ніхто не шле.
  it("takes the signal of a register from its entry", () => {
    const silent = catalogIndex(
      [],
      [register, catalogEntryRecords({ signal: false })]
    )
    expect(silent.targetById.get(REGISTER_ID)!.signal).toBe(true)
    expect(silent.targetById.get(RECORDS_ID)!.signal).toBe(false)
  })

  it("takes the rights of an object and of a register from their entries", () => {
    const own = catalogRights()
    const notes = catalogRights({ readBoundary: [] })
    const { targetById } = catalogIndex(
      [{ ...doc, rights: own }],
      [register, catalogEntryRecords({ rights: notes })]
    )
    expect(targetById.get(RECORDER_ID)!.rights).toBe(own)
    expect(targetById.get(RECORDS_ID)!.rights).toBe(notes)
    expect(targetById.get(REGISTER_ID)!.rights).toBeUndefined()
  })

  it("keeps the index when a consumer writes into a mapped error", () => {
    const error = errorFromWire(index, {
      code: "command.rejected",
      object: REGISTER_ID,
    })
    expect(() => Object.assign(error.object!, { name: "Other" })).toThrow(
      TypeError
    )
    expect(index.targetById.get(REGISTER_ID)!.ref).toStrictEqual(STOCK)
  })

  it("is not a catalog entry by type", () => {
    const target = index.targetById.get(RECORDER_ID)!
    // @ts-expect-error у цілі немає реквізитів і ключа
    const entry: CatalogEntry = target
    expect(entry).toBe(target)
  })

  it.each<[string, () => unknown]>([
    [
      "a register with the UUID of an object",
      () => catalogIndex([doc], [{ ...register, id: doc.id }]),
    ],
    [
      "two objects with one UUID",
      () => catalogIndex([doc, { ...doc, name: "Other" }]),
    ],
    [
      "two objects with one name",
      () => catalogIndex([doc, { ...doc, id: UNKNOWN_ID }]),
    ],
    [
      "two registers with one name",
      () => catalogIndex([], [register, { ...register, id: UNKNOWN_ID }]),
    ],
  ])("refuses %s", (_, build) => {
    expect(build).toThrow(/catalog\.duplicate-target/)
  })
})
