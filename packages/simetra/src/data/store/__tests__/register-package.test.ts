import { describe, expect, it } from "vitest"
import {
  catalogEntryAttribute,
  catalogEntryRecords,
} from "../../../model/runtime/__tests__/entries"
import { DataError } from "../../errors"
import { registerPackage } from "../command-package"
import type { RegisterWriteOperation, Values } from "../types"
import { S } from "./core-support"
import {
  DAY,
  FILTER,
  NEXT_DAY,
  rateRow,
  rates,
  readOnly,
} from "./register-write-support"

/*
 * Пакет запису регістра: що саме з побаченого автором іде в `expected`
 * (`docs/superpowers/specs/2026-12-22-register-record-write-design.md` §5.5).
 * Викликач передає рядок вигляду як є, тож зайве прибирає лише пакет.
 */

const seen = rateRow("41")
const change = { period: DAY, rate: "43" }
const sent = (op: RegisterWriteOperation) => {
  const [operation] = registerPackage(rates, [op])
  if (operation?.action !== "write") throw new Error("no write was built")
  return operation
}

describe("the package of a register write", () => {
  it("is one `write` per operation, in order, with the input as given", () => {
    const drop: RegisterWriteOperation = {
      mode: "replace",
      filter: { ...FILTER, period: DAY },
      records: [],
      expected: [seen],
    }
    const add: RegisterWriteOperation = {
      mode: "keepExisting",
      filter: FILTER,
      records: [change],
    }
    const object = { kind: "InformationRegister", name: "Rates" }
    expect(registerPackage(rates, [drop, add])).toEqual([
      {
        ...{ action: "write", object, mode: "replace", filter: drop.filter },
        records: [],
        expected: [{ rate: "41", note: "bank" }],
      },
      { action: "write", object, ...add },
    ])
  })

  it.each<
    [string, Partial<RegisterWriteOperation>, readonly Values[], unknown]
  >([
    [
      "a changed record: its key and the fields the record names",
      {},
      [seen],
      [{ period: DAY, rate: "41" }],
    ],
    [
      "a record `replace` deletes: every field seen",
      { mode: "replace" },
      [seen, rateRow("42", { period: NEXT_DAY })],
      [
        { period: DAY, rate: "41" },
        { period: NEXT_DAY, rate: "42", note: "bank" },
      ],
    ],
    [
      "a dimension the record leaves out is the empty one of the seen row",
      { filter: { org: S } },
      [rateRow("41", { currency: null })],
      [{ period: DAY, currency: null, rate: "41" }],
    ],
    [
      "another dimension is another key",
      { filter: { org: S } },
      [seen],
      [{ period: DAY, currency: "USD", rate: "41", note: "bank" }],
    ],
    [
      "the period is compared as given: another notation is another key",
      {},
      [rateRow("41", { period: "2026-12-22T00:00:00Z" })],
      [{ period: "2026-12-22T00:00:00Z", rate: "41", note: "bank" }],
    ],
    [
      "a record of the filter alone stays a record",
      {
        filter: { ...FILTER, period: DAY },
        records: [{}],
      },
      [FILTER],
      [{}],
    ],
    ["nothing seen stays nothing", {}, [], []],
  ])("%s", (_, over, expected, wire) => {
    const op = {
      ...{ mode: "merge", filter: FILTER, records: [change] },
      ...over,
      expected,
    } as RegisterWriteOperation
    expect(sent(op).expected).toEqual(wire)
  })
})

describe("the caller errors of a register write", () => {
  const good = {
    mode: "merge",
    filter: FILTER,
    records: [change],
    expected: [seen],
  }
  const without = (name: string, value?: unknown) => {
    const row: Record<string, unknown> = { ...seen, [name]: value }
    if (value === undefined) delete row[name]
    return row
  }

  it.each<[string, string, unknown]>([
    ["no operation", "data.perform-payload-invalid", []],
    ["not an array", "data.perform-payload-invalid", good],
    ["an operation that is no object", "data.perform-payload-invalid", [null]],
    [
      "an unknown mode",
      "data.perform-payload-invalid",
      [{ ...good, mode: "append" }],
    ],
    [
      "a filter that is no object",
      "data.perform-payload-invalid",
      [{ ...good, filter: [] }],
    ],
    [
      "records that are no array",
      "data.perform-payload-invalid",
      [{ ...good, records: change }],
    ],
    [
      "a record that is no object",
      "data.perform-payload-invalid",
      [{ ...good, records: ["x"] }],
    ],
    // Забуте `expected` мовчки стерло б чужу правку.
    [
      "merge without `expected`",
      "data.perform-payload-invalid",
      [{ ...good, expected: undefined }],
    ],
    [
      "replace without `expected`",
      "data.perform-payload-invalid",
      [{ mode: "replace", filter: FILTER, records: [] }],
    ],
    [
      "keepExisting with `expected`",
      "data.perform-payload-invalid",
      [{ ...good, mode: "keepExisting" }],
    ],
    [
      "an unknown attribute of the filter",
      "data.unknown-attribute",
      [{ ...good, filter: { ...FILTER, city: "x" } }],
    ],
    [
      "an unknown attribute of a record",
      "data.unknown-attribute",
      [{ ...good, records: [{ ...change, city: "x" }] }],
    ],
    [
      "an unknown attribute of an expected record",
      "data.unknown-attribute",
      [{ ...good, expected: [{ ...seen, city: "x" }] }],
    ],
    [
      "a changed field its expected record does not name",
      "data.base-values-incomplete",
      [{ ...good, expected: [without("rate")] }],
    ],
    [
      "the second operation is judged too",
      "data.base-values-incomplete",
      [good, { ...good, expected: [without("rate")] }],
    ],
  ])("%s", (_, code, operations) => {
    expect(() => registerPackage(rates, operations as never)).toThrow(
      expect.objectContaining({ code })
    )
  })

  it.each<[string, Partial<RegisterWriteOperation>]>([
    ["filter", { filter: { ...FILTER, city: "x" } }],
    ["records", { records: [{ ...change, city: "x" }] }],
    ["expected", { expected: [{ ...seen, city: "x" }] }],
  ])("an unknown attribute: the message names %s", (place, over) => {
    expect(() =>
      registerPackage(rates, [{ ...good, ...over } as never])
    ).toThrow(`${place} of an operation names a field`)
  })

  it("a value the catalog does not know is not a value the author saw", () => {
    const expected = [{ ...seen, rate: undefined }]
    expect(() =>
      registerPackage(rates, [{ ...good, expected } as never])
    ).toThrow(expect.objectContaining({ code: "data.base-values-incomplete" }))
  })

  it("a register without the operation write is refused", () => {
    expect(() => registerPackage(readOnly, [good as never])).toThrow(DataError)
    expect(() => registerPackage(readOnly, [good as never])).toThrow(
      expect.objectContaining({ code: "data.perform-not-performable" })
    )
  })
})

// Реквізити `filter` з `expected` прибирає клієнт, тож чужий ключ сервер уже не
// побачить: мовчазне прибирання зробило б з баченого запису інший.
describe("an expected record of another key than the filter", () => {
  const day = { ...FILTER, period: DAY }
  const eur = { ...FILTER, currency: "EUR" }
  const subject = (name: string, id = S) => ({ type: `Catalog.${name}`, id })
  const pairs = catalogEntryRecords({
    ...rates,
    records: {
      columns: [
        ...rates.records!.columns,
        catalogEntryAttribute({
          ...{ name: "subject", column: "subject_id", type: "Ref" },
          pair: {
            typeColumn: "subject_type",
            targets: ["Project", "Region"].map((name) => ({
              ...{ object: { kind: "Catalog", name }, label: name },
            })),
          },
        }),
      ],
      key: [...rates.records!.key, "subject_type", "subject_id"],
    },
  })
  const project = { ...FILTER, subject: subject("Project") }

  it.each<[string, Partial<RegisterWriteOperation>, Values]>([
    ["merge, a dimension", { filter: eur }, seen],
    [
      "replace of nothing, a dimension",
      { mode: "replace", filter: { ...eur, period: DAY }, records: [] },
      seen,
    ],
    [
      "replace of nothing, the period",
      { mode: "replace", filter: day, records: [] },
      rateRow("41", { period: NEXT_DAY }),
    ],
    [
      "a dimension the filter leaves empty",
      { filter: { ...FILTER, currency: null } },
      seen,
    ],
    ["an empty dimension of the record", {}, rateRow("41", { currency: null })],
    // `undefined` у рядку вигляду — значення, якого каталог не знає.
    [
      "a value the catalog does not know under an empty filter",
      { filter: { ...FILTER, currency: null } },
      rateRow("41", { currency: undefined }),
    ],
    [
      "a pair of another type with the same id",
      { filter: project },
      { ...seen, subject: subject("Region") },
    ],
    [
      "a pair of another id",
      { filter: project },
      { ...seen, subject: subject("Project", rates.id) },
    ],
  ])("is refused: %s", (_, over, expected) => {
    const op = {
      ...{ mode: "merge", filter: FILTER, records: [change] },
      ...{ ...over, expected: [expected] },
    } as RegisterWriteOperation
    expect(() => registerPackage(pairs, [op])).toThrow(
      expect.objectContaining({ code: "data.perform-payload-invalid" })
    )
  })

  it("is refused also after a record of the right key", () => {
    const expected = [seen, rateRow("42", { currency: "EUR" })]
    expect(() =>
      sent({ mode: "replace", filter: FILTER, records: [], expected })
    ).toThrow(expect.objectContaining({ code: "data.perform-payload-invalid" }))
  })

  it.each<[string, Values]>([
    ["one moment in another notation", { period: "2026-12-22T00:00:00Z" }],
    ["an id in another letter case", { org: S.toUpperCase() }],
    ["the same pair", { subject: { id: S, type: "Catalog.Project" } }],
  ])("%s is the same key", (_, over) => {
    const [operation] = registerPackage(pairs, [
      {
        ...{ mode: "replace", records: [] },
        filter: { ...project, period: DAY },
        expected: [{ ...seen, ...over }],
      },
    ])
    expect(operation).toMatchObject({
      expected: [{ rate: "41", note: "bank" }],
    })
  })

  it("a record that does not name the attribute of the filter is taken", () => {
    const expected = [{ rate: "41", note: "bank" }]
    const op = { mode: "replace", filter: day, records: [], expected } as const
    expect(sent(op).expected).toEqual(expected)
  })
})
