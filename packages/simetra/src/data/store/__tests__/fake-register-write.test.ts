import { operationToWire, type Operation } from "simetra/model"
import { describe, expect, it } from "vitest"
import { createFakeSource } from "../testing/fake-source"
import { OBJECTS, S } from "./core-support"
import {
  DAY,
  FILTER,
  NEXT_DAY,
  RATES,
  rateRow,
  rates,
  setRates,
} from "./register-write-support"

/*
 * Операція `write` фейкового сервера проти таблиці режимів і правил `expected`
 * (`docs/superpowers/specs/2026-12-22-register-record-write-design.md` §5.3).
 */

type Write = Omit<Extract<Operation, { action: "write" }>, "action" | "object">

const setup = (...rows: readonly Record<string, unknown>[]) =>
  setupWith(rates, ...rows)

const setupWith = (
  register: typeof rates,
  ...rows: readonly Record<string, unknown>[]
) => {
  const fake = createFakeSource({
    objects: OBJECTS,
    registers: [register],
    epoch: "e".repeat(64),
  })
  setRates(fake, ...rows)
  const run = (writes: readonly Write[], kernelHash = rates.kernelHash!) => {
    const batch = writes.map((write) => {
      const mapped = operationToWire(fake.index, {
        action: "write",
        object: { kind: "InformationRegister", name: "Rates" },
        ...write,
      })
      if (!mapped.ok) throw new Error("fixture: operation does not map")
      return mapped.value
    })
    return fake.server.run({ batch, kernels: { [rates.id]: kernelHash } })
  }
  return { fake, run, stored: () => fake.registerRows(RATES, "records") }
}

/** `DAY`, як його пише `toISOString()`. */
const SAME_DAY = "2026-12-22T00:00:00.000Z"
const A = rateRow("41")
const B = rateRow("42", { period: NEXT_DAY })
const OTHER = rateRow("50", { currency: "EUR" })
const conflict = (operationIndex: number) => ({
  error: {
    code: "command.conflict",
    reason: "fields",
    fate: "not_applied",
    object: { kind: "InformationRegister", name: "Rates" },
    operationIndex,
  },
})

describe("fake server: the modes of a register write", () => {
  const LATER = "2026-12-24T00:00:00.000000Z"
  const records = [
    { period: DAY, rate: "43" },
    { period: LATER, rate: "44" },
  ]
  // Нове неназване поле порожнє, а наявне лишається.
  const added = rateRow("44", { period: LATER, note: null })

  it.each<[string, Pick<Write, "mode" | "expected">, readonly unknown[]]>([
    [
      "replace",
      {
        mode: "replace",
        // Запис наступного дня видаляють, тож названо всі його поля.
        expected: [
          { period: DAY, rate: "41" },
          { period: NEXT_DAY, rate: "42", note: "bank" },
        ],
      },
      [OTHER, rateRow("43"), added],
    ],
    [
      "merge",
      { mode: "merge", expected: [{ period: DAY, rate: "41" }] },
      [OTHER, B, rateRow("43"), added],
    ],
    ["keepExisting", { mode: "keepExisting" }, [OTHER, A, B, added]],
  ])("%s", async (_, write, after) => {
    const { run, stored } = setup(A, B, OTHER)
    const answer = await run([{ ...write, filter: FILTER, records }])
    expect(answer).toEqual({
      operations: [{ row: null, previousVersion: null, writtenVersion: null }],
      changes: [],
      epoch: "e".repeat(64),
    })
    expect(stored()).toHaveLength(after.length)
    expect(stored()).toEqual(expect.arrayContaining([...after]))
  })

  it("an empty dimension the record leaves out is null, and the whole key may stand in the filter", async () => {
    const { run, stored } = setup()
    await run([
      {
        mode: "merge",
        filter: { org: S, period: DAY },
        records: [{ rate: "1" }],
        expected: [],
      },
    ])
    expect(stored()).toEqual([rateRow("1", { currency: null, note: null })])
    await run([
      {
        mode: "replace",
        filter: { org: S, currency: null, period: DAY },
        records: [],
        expected: [{ rate: "1", note: null }],
      },
    ])
    expect(stored()).toEqual([])
  })
})

// `toISOString()` дає інший запис моменту, ніж вигляд: порівняння текстом
// показало б формі вільний ключ там, де сервер бачить зайнятий.
describe("fake server: a key and a value compare by the type of the column", () => {
  const ORG = S.toUpperCase()

  it("merge that expects nothing meets the stored key in another notation", async () => {
    const { run, stored } = setup(A)
    const records = [{ period: SAME_DAY, rate: "43" }]
    await expect(
      run([{ mode: "merge", filter: FILTER, records, expected: [] }])
    ).rejects.toMatchObject(conflict(0))
    expect(stored()).toEqual([A])
  })

  it("merge changes the stored record and keeps its key as it was", async () => {
    const { run, stored } = setup(A, B)
    await run([
      {
        mode: "merge",
        filter: { org: ORG, currency: "USD" },
        records: [{ period: SAME_DAY, rate: "43" }],
        expected: [{ period: "2026-12-22T02:00:00+02:00", rate: "41.0" }],
      },
    ])
    expect(stored()).toEqual([rateRow("43"), B])
  })

  it("keepExisting leaves the stored record alone", async () => {
    const { run, stored } = setup(A)
    const records = [{ period: SAME_DAY, rate: "43" }]
    await run([{ mode: "keepExisting", filter: FILTER, records }])
    expect(stored()).toEqual([A])
  })

  it.each([
    ["the moment", { ...FILTER, period: "2026-12-22T02:00:00+02:00" }],
    ["the id", { org: ORG, currency: "USD", period: DAY }],
  ])("replace finds the record by %s of the filter", async (_, filter) => {
    const { run, stored } = setup(A, B)
    const expected = [{ rate: "41", note: "bank" }]
    await run([{ mode: "replace", filter, records: [], expected }])
    expect(stored()).toEqual([B])
  })
})

describe("fake server: `expected` of a register write", () => {
  const over = (write: Partial<Write>): Write =>
    ({ filter: FILTER, records: [], ...write }) as Write
  const change = { period: DAY, rate: "43" }

  it.each<[string, Write, "ok" | "conflict"]>([
    [
      "merge: a named field differs",
      over({
        ...{ mode: "merge", records: [change] },
        expected: [{ period: DAY, rate: "40" }],
      }),
      "conflict",
    ],
    [
      "merge: a field nobody names may differ, and so may another record",
      over({
        ...{ mode: "merge", records: [change] },
        expected: [{ period: DAY, rate: "41" }],
      }),
      "ok",
    ],
    [
      "merge: nothing is expected over a stored key",
      over({ mode: "merge", records: [change], expected: [] }),
      "conflict",
    ],
    [
      "merge: a record is expected that is not stored",
      over({
        ...{ mode: "merge", filter: { org: S, currency: "GBP" } },
        records: [change],
        expected: [{ period: DAY, rate: "41" }],
      }),
      "conflict",
    ],
    [
      "replace: a record under the filter the author has not seen",
      over({
        mode: "replace",
        expected: [{ period: DAY, rate: "41", note: "bank" }],
      }),
      "conflict",
    ],
    [
      "replace: a field of a deleted record differs",
      over({
        mode: "replace",
        expected: [
          { period: DAY, rate: "41", note: "bank" },
          { period: NEXT_DAY, rate: "42", note: "other" },
        ],
      }),
      "conflict",
    ],
  ])("%s", async (_, write, outcome) => {
    const { run, stored } = setup(A, B, OTHER)
    if (outcome === "ok") {
      await run([write])
      expect(stored()).toContainEqual(rateRow("43"))
      return
    }
    await expect(run([write])).rejects.toMatchObject(conflict(0))
    expect(stored()).toEqual([A, B, OTHER])
  })

  it("a refused second operation undoes the first", async () => {
    const { run, stored } = setup(A, B)
    const moved = { period: NEXT_DAY, rate: "41" }
    await expect(
      run([
        over({
          ...{ mode: "replace", filter: { ...FILTER, period: DAY } },
          expected: [{ rate: "41", note: "bank" }],
        }),
        over({ mode: "merge", records: [moved], expected: [] }),
      ])
    ).rejects.toMatchObject(conflict(1))
    expect(stored()).toEqual([A, B])
  })

  it.each<[string, Write, string]>([
    // Звуження за реквізитом поза ключем видалило б запис, якого сервер не чіпає.
    [
      "an attribute outside the key in the filter",
      over({
        ...{ mode: "replace", filter: { ...FILTER, note: "bank" } },
        expected: [],
      }),
      "filter.note",
    ],
    [
      "one key twice in two notations",
      over({
        ...{ mode: "merge", expected: [] },
        records: [change, { ...change, period: SAME_DAY }],
      }),
      "records.1",
    ],
    [
      "a field of the filter repeated in a record",
      over({ mode: "merge", records: [{ ...change, org: S }], expected: [] }),
      "records.0.org",
    ],
    [
      "one key twice",
      over({ mode: "merge", records: [change, change], expected: [] }),
      "records.1",
    ],
    [
      "nothing to merge",
      over({ mode: "merge", records: [], expected: [] }),
      "records",
    ],
    [
      "a changed field without its base",
      over({ mode: "merge", records: [change], expected: [{ period: DAY }] }),
      "expected.0.rate",
    ],
    [
      "a deleted record without one of its fields",
      over({ mode: "replace", expected: [{ period: DAY, rate: "41" }] }),
      "expected.0.note",
    ],
    [
      "a key the operation does not touch",
      over({
        ...{ mode: "merge", records: [change] },
        expected: [{ period: NEXT_DAY, rate: "42" }],
      }),
      "expected.0",
    ],
    // Період — колонка ключа, яка не буває порожньою.
    [
      "a record without its period",
      over({ mode: "merge", records: [{ rate: "43" }], expected: [] }),
      "records.0.period",
    ],
    [
      "a record without its period in keepExisting",
      over({ mode: "keepExisting", records: [change, { rate: "43" }] }),
      "records.1.period",
    ],
    [
      "a record with an empty period",
      over({
        ...{ mode: "merge", expected: [] },
        records: [{ period: null, rate: "43" }],
      }),
      "records.0.period",
    ],
    [
      "an expected record without its period",
      over({
        ...{ mode: "merge", records: [change] },
        expected: [{ rate: "41" }],
      }),
      "expected.0.period",
    ],
    [
      "an empty period in the filter",
      over({
        ...{ mode: "replace", expected: [] },
        filter: { ...FILTER, period: null },
      }),
      "filter.period",
    ],
    // Інакше пропущений ключ стер би весь регістр організації.
    [
      "replace over the scope alone",
      over({ mode: "replace", filter: { org: S }, expected: [] }),
      "filter",
    ],
  ])("refuses %s", async (_, write, path) => {
    const { run, stored } = setup(A, B)
    await expect(run([write])).rejects.toMatchObject({
      error: {
        ...{ code: "command.invalid", path, fate: "not_applied" },
        ...{ operationIndex: 0 },
        pathKind: path.includes(".") ? "record" : "structural",
      },
    })
    expect(stored()).toEqual([A, B])
  })
})

describe("fake server: what the filter of `replace` names", () => {
  it.each<[string, Write["filter"], unknown[]]>([
    ["the period alone is enough", { org: S, period: DAY }, [B]],
    ["a dimension alone is enough", { org: S, currency: "USD" }, []],
    ["an empty dimension is named too", { org: S, currency: null }, [A, B]],
  ])("%s", async (_, filter, left) => {
    const { run, stored } = setup(A, B)
    const expected = [A, B]
      .filter((row) => !left.includes(row))
      .map((row) =>
        Object.fromEntries(
          Object.entries(row).filter(([name]) => !Object.hasOwn(filter, name))
        )
      )
    await run([{ mode: "replace", filter, records: [], expected }])
    expect(stored()).toEqual(left)
  })

  it("merge takes the scope alone: it deletes nothing", async () => {
    const { run, stored } = setup(B)
    const records = [{ currency: "USD", period: DAY, rate: "41", note: "bank" }]
    await run([{ mode: "merge", filter: { org: S }, records, expected: [] }])
    expect(stored()).toEqual([B, A])
  })

  // Ні виміру, ні періоду немає: набір — єдиний запис організації.
  it("a register with the scope alone in its key takes the scope alone", async () => {
    const single = {
      ...rates,
      fields: rates.fields.filter((f) => f.role !== "dimension"),
      periodicity: undefined,
      records: { columns: rates.records!.columns, key: ["org_col"] },
    }
    const { run, stored } = setupWith(single, A)
    await run([
      {
        ...{ mode: "replace", filter: { org: S }, records: [] },
        expected: [{ currency: "USD", period: DAY, rate: "41", note: "bank" }],
      },
    ])
    expect(stored()).toEqual([])
  })
})

describe("fake server: the ends of a register write", () => {
  const write: Write = {
    mode: "merge",
    filter: FILTER,
    records: [{ period: DAY, rate: "43" }],
    expected: [{ period: DAY, rate: "41" }],
  }

  it("a foreign kernel hash is stale-client with the register", async () => {
    const { run, stored } = setup(A)
    await expect(run([write], "f".repeat(64))).rejects.toMatchObject({
      error: {
        code: "command.stale-client",
        object: { kind: "InformationRegister", name: "Rates" },
        fate: "not_applied",
      },
    })
    expect(stored()).toEqual([A])
  })

  it("an answer lost after the write leaves the write, one lost before it does not", async () => {
    const { fake, run, stored } = setup(A)
    fake.breaksBeforeRun = true
    await expect(run([write])).rejects.toThrow("before the server")
    expect(stored()).toEqual([A])
    fake.breaksBeforeRun = false
    fake.afterWrite = "lost"
    await expect(run([write])).rejects.toThrow("after the commit")
    expect(stored()).toEqual([rateRow("43")])
  })
})
