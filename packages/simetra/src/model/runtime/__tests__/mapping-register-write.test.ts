import { describe, expect, it } from "vitest"
import {
  wireOperationSchema,
  wireWriteErrorSchema,
  type WireOperation,
} from "../envelope"
import type { CommandError } from "../errors"
import {
  catalogIndex,
  errorFromWire,
  errorToWire,
  operationFromWire,
  operationToWire,
  type WireMappedError,
} from "../mapping"
import type { Operation } from "../operation"
import {
  OBJECT_ID,
  RECORDS_ID,
  RECORDER_ID,
  REGISTER_ID,
  catalogEntry,
  catalogEntryRecords,
  catalogEntryRegister,
  registerColumn,
} from "./entries"

// Регістр з кожною формою колонки, яку мапінг перекладає: ім'я, пара (вимір),
// перерахування. Логічне ім'я ніде не дорівнює колонці.
const columns = [
  registerColumn("org", "org_id"),
  registerColumn("period", "period_at", { type: "DateTime" }),
  registerColumn("subject", "subject_id", {
    type: "Ref",
    pair: {
      typeColumn: "subject_type",
      targets: [
        { object: { kind: "Catalog", name: "Task" }, label: "task" },
        { object: { kind: "Document", name: "Doc" }, label: "doc" },
      ],
    },
  }),
  registerColumn("rate", "rate_value", { type: "Numeric" }),
  registerColumn("grade", "grade_label", {
    type: "Ref",
    enumValues: [{ name: "High", label: "high" }],
  }),
]
const rates = catalogEntryRecords({
  records: {
    columns,
    key: ["org_id", "subject_type", "subject_id", "period_at"],
  },
})
const doc = catalogEntry({ id: RECORDER_ID, kind: "Document", name: "Doc" })
const index = catalogIndex(
  [catalogEntry(), doc],
  [rates, catalogEntryRegister()]
)

const RATES = { kind: "InformationRegister", name: "Rates" } as const
const ID = "11111111-1111-4111-8111-111111111111"
const AT = "2026-01-05T10:00:00+02:00"
const subject = { type: "Catalog.Task", id: ID }
const wireSubject = { subject_type: "task", subject_id: ID }
const NO_SUBJECT = { subject_type: null, subject_id: null }

type Write = Extract<Operation, { action: "write" }>
type WireWrite = Extract<WireOperation, { action: "write" }>
const logicalOf = (rest: Partial<Write>): Write => ({
  action: "write",
  object: { ...RATES },
  mode: "merge",
  filter: { org: ID },
  records: [{ rate: "1.50" }],
  ...rest,
})
const wireOf = (rest: Partial<WireWrite>): WireWrite => ({
  action: "write",
  object: RECORDS_ID,
  mode: "merge",
  filter: { org_id: ID },
  records: [{ rate_value: "1.50" }],
  ...rest,
})

describe("write: operationToWire / operationFromWire", () => {
  // Пара — завжди дві колонки, також порожня: одна без другої змінила б вид
  // посилання.
  it.each<[string, Partial<Write>, Partial<WireWrite>]>([
    ["names and an omitted expected", {}, {}],
    [
      "a pair in filter",
      { filter: { org: ID, subject, period: AT } },
      { filter: { org_id: ID, ...wireSubject, period_at: AT } },
    ],
    [
      "an empty pair in filter",
      { filter: { subject: null } },
      { filter: NO_SUBJECT },
    ],
    [
      "pairs in records, each record on its own",
      { records: [{ subject, grade: "High" }, { subject: null }, {}] },
      {
        records: [{ ...wireSubject, grade_label: "high" }, NO_SUBJECT, {}],
      },
    ],
    [
      "pairs in expected",
      { expected: [{ subject, rate: null }, { subject: null }] },
      { expected: [{ ...wireSubject, rate_value: null }, NO_SUBJECT] },
    ],
    [
      "an empty expected of a replace",
      { mode: "replace", records: [], expected: [] },
      { mode: "replace", records: [], expected: [] },
    ],
  ])("round-trips %s", (_name, logical, wire) => {
    const op = logicalOf(logical)
    const mapped = operationToWire(index, op)
    // `toStrictEqual`: пропущене `expected` мусить лишитись пропущеним, бо
    // порожнє й неназване — різні твердження.
    expect(mapped).toStrictEqual({ ok: true, value: wireOf(wire) })
    expect(operationFromWire(index, wireOf(wire))).toStrictEqual({
      ok: true,
      value: op,
    })
    if (op.expected !== undefined)
      expect(wireOperationSchema.safeParse(wireOf(wire)).success).toBe(true)
  })

  it.each<[string, Partial<Write>, string, string]>([
    ["filter", { filter: { rate: "x" } }, "filter.rate", "record"],
    [
      "a record",
      { records: [{}, { subject: { type: "Catalog.Nope", id: ID } }] },
      "records.1.subject",
      "record",
    ],
    [
      "expected",
      { expected: [{ grade: "Low" }] },
      "expected.0.grade",
      "record",
    ],
    [
      "a record that is not an object",
      { records: [1 as unknown as Record<string, unknown>] },
      "records.0",
      "record",
    ],
    [
      "a filter that is not an object",
      { filter: [] as unknown as Record<string, unknown> },
      "filter",
      "structural",
    ],
    [
      "expected that is not an array",
      { expected: {} as unknown as [] },
      "expected",
      "structural",
    ],
  ])("refuses a bad value toWire: %s", (_name, logical, path, pathKind) => {
    expect(operationToWire(index, logicalOf(logical))).toEqual({
      ok: false,
      invalid: { code: "command.invalid", path, pathKind },
    })
  })

  it.each<[string, Partial<WireWrite>, string]>([
    [
      "half of a pair in filter",
      { filter: { subject_id: ID } },
      "filter.subject",
    ],
    [
      "half of a pair in a record",
      { records: [{ subject_type: "task" }] },
      "records.0.subject",
    ],
    [
      "half of a pair in expected",
      { expected: [{}, { subject_id: ID }] },
      "expected.1.subject",
    ],
    [
      "the name of an enumeration value instead of its label",
      { records: [{ grade_label: "High" }] },
      "records.0.grade",
    ],
  ])("refuses fromWire: %s", (_name, wire, path) => {
    expect(operationFromWire(index, wireOf(wire))).toEqual({
      ok: false,
      invalid: { code: "command.invalid", path, pathKind: "record" },
    })
  })

  it.each(["filter", "records", "expected"] as const)(
    "a name and a column outside the register are unknown in %s",
    (field) => {
      const at = (values: Record<string, unknown>) => ({
        [field]: field === "filter" ? values : [values],
      })
      // Ім'я замість колонки теж невідоме, і навпаки.
      expect(operationToWire(index, logicalOf(at({ rate_value: 1 })))).toEqual({
        ok: false,
        unknown: { object: RECORDS_ID, name: "rate_value" },
      })
      expect(operationFromWire(index, wireOf(at({ rate: 1 })))).toEqual({
        ok: false,
        unknown: { object: RECORDS_ID, column: "rate" },
      })
    }
  )

  // Ціль обирає дія: запис регістра повз ядро об'єкта й навпаки неможливий.
  it("write looks only in the registers, every other action only in the objects", () => {
    const task = { kind: "Catalog", name: "Task" } as const
    expect(operationToWire(index, logicalOf({ object: task }))).toEqual({
      ok: false,
      unknown: { object: "Catalog.Task" },
    })
    expect(operationFromWire(index, wireOf({ object: OBJECT_ID }))).toEqual({
      ok: false,
      unknown: { object: OBJECT_ID },
    })
    expect(
      operationToWire(index, {
        action: "delete",
        object: RATES,
        id: ID,
        expectedVersion: 1,
      })
    ).toEqual({ ok: false, unknown: { object: "InformationRegister.Rates" } })
    expect(
      operationFromWire(index, {
        action: "delete",
        object: RECORDS_ID,
        id: ID,
        expectedVersion: 1,
      })
    ).toEqual({ ok: false, unknown: { object: RECORDS_ID } })
  })

  it("a register without records is no target of write", () => {
    expect(
      operationToWire(
        index,
        logicalOf({ object: { kind: "AccumulationRegister", name: "Stock" } })
      )
    ).toEqual({ ok: false, unknown: { object: "AccumulationRegister.Stock" } })
    expect(operationFromWire(index, wireOf({ object: REGISTER_ID }))).toEqual({
      ok: false,
      unknown: { object: REGISTER_ID },
    })
  })
})

describe("the refusal of a write: errorToWire / errorFromWire", () => {
  const refusal = (rest: object): CommandError =>
    ({
      code: "command.invalid",
      object: RATES,
      operation: "write",
      fate: "not_applied",
      ...rest,
    }) as CommandError

  it.each([
    ["filter.subject", "filter.subject_id"],
    ["records.12", "records.12"],
    ["records.0.rate", "records.0.rate_value"],
    ["expected.3.grade", "expected.3.grade_label"],
    // Невідоме ім'я й чужа форма проходять як є: шлях не губиться.
    ["records.0.nope", "records.0.nope"],
    ["records.rate", "records.rate"],
    ["filter", "filter"],
    ["other.0.rate", "other.0.rate"],
  ])("a record path %s ↔ %s", (path, column) => {
    const logical = refusal({ path, pathKind: "record" })
    const wire = errorToWire(index, logical)
    expect(wire).toEqual({
      ...logical,
      object: RECORDS_ID,
      path: column,
    })
    expect(wireWriteErrorSchema.safeParse(wire).success).toBe(true)
    expect(errorFromWire(index, wire)).toEqual(logical)
  })

  it("attributes and the position of the operation", () => {
    const logical = refusal({
      code: "command.constraint",
      kind: "notNull",
      attributes: ["rate", "subject"],
      operationIndex: 1,
    })
    const wire = errorToWire(index, logical)
    expect(wire).toMatchObject({
      attributes: ["rate_value", "subject_id"],
      operationIndex: 1,
    })
    expect(wireWriteErrorSchema.safeParse(wire).success).toBe(true)
    expect(errorFromWire(index, wire)).toEqual(logical)
  })

  // Шлях читання відносний джерела, тож лишається логічним в обидва боки.
  it.each(["structural", "attribute"] as const)(
    "a %s path of a register stays logical",
    (pathKind) => {
      const error = { code: "command.invalid", path: "rate", pathKind } as const
      expect(errorToWire(index, { ...error, object: RATES }).path).toBe("rate")
      const wire: WireMappedError = {
        ...error,
        path: "rate_value",
        object: RECORDS_ID,
      }
      expect(errorFromWire(index, wire).path).toBe("rate_value")
    }
  )

  it("a record path of an object passes unchanged", () => {
    const error = {
      code: "command.invalid",
      object: { kind: "Document", name: "Doc" },
      path: "filter.org",
      pathKind: "record",
    } as const
    expect(errorToWire(index, error).path).toBe("filter.org")
  })
})
