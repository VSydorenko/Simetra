import { afterEach, describe, expect, it } from "vitest"
import type { WireWriteError } from "simetra/model"
import { writerOf } from "../data-writer"
import { mutationStatus } from "../store/mutation-status"
import type { DataRuntime } from "../runtime/runtime"
import { OBJECTS, settle } from "../store/__tests__/core-support"
import {
  DAY,
  FILTER,
  RATES,
  mergeRate,
  rateRow,
  rates,
  setRates,
} from "../store/__tests__/register-write-support"
import { createFakeSource } from "../store/testing/fake-source"
import { createTestRuntime, testCatalog } from "../store/testing/test-runtime"
import { failedWrite } from "./support"

/*
 * `writeRecords` через публічну межу: копія входу викликача й відмова, що
 * пройшла дріт (`docs/architecture/client-write.md` «Пакет команди», «Знімок
 * входу»).
 */

const runtimes: DataRuntime[] = []
afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.dispose()
})

async function opened() {
  const fake = createFakeSource({
    ...{ objects: OBJECTS, registers: [rates], epoch: "e".repeat(64) },
  })
  setRates(fake, rateRow("41"))
  const catalog = { ...testCatalog(), registers: [rates] }
  const made = createTestRuntime({ fake, catalog })
  runtimes.push(made.runtime)
  await settle()
  const sent = () =>
    made.wire.calls.flatMap(({ request }) =>
      request.type === "run" ? [request] : []
    )
  return { ...made, writer: writerOf(made.runtime), sent }
}

const flip = (first: unknown, second: unknown) => {
  let reads = 0
  return { enumerable: true, get: () => (reads++ === 0 ? first : second) }
}

describe("the refusal of a register write over the wire", () => {
  it("a conflict names the register and the operation", async () => {
    const { writer } = await opened()
    const m = writer.writeRecords(RATES, [mergeRate("43", rateRow("40"))])
    const error = {
      ...{ code: "command.conflict", reason: "fields", fate: "not_applied" },
      object: { kind: "InformationRegister", name: "Rates" },
      operationIndex: 0,
    }
    expect(await m.settled).toEqual({ ok: false, error })
    expect(mutationStatus(m)).toMatchObject({ state: "conflict", error })
  })

  it("a refused field comes back by its logical name", async () => {
    const { writer, wire } = await opened()
    wire.replies.push(
      failedWrite({
        ...{ code: "command.constraint", fate: "not_applied" },
        ...{ object: rates.id, path: "records.0.rate_col", pathKind: "record" },
        ...{ operationIndex: 0, attributes: ["rate_col"] },
      } as WireWriteError)
    )
    const m = writer.writeRecords(RATES, [mergeRate("43", rateRow("41"))])
    expect(mutationStatus(m).state).toBe("pending")
    await m.settled
    expect(mutationStatus(m)).toMatchObject({
      state: "failed",
      error: {
        ...{ code: "command.constraint", fate: "not_applied" },
        ...{ path: "records.0.rate", pathKind: "record" },
        ...{ operationIndex: 0, attributes: ["rate"] },
        object: { kind: "InformationRegister", name: "Rates" },
      },
    })
  })
})

describe("the input of a register write", () => {
  it("each field is read once, whatever a getter gives next", async () => {
    const { writer, sent } = await opened()
    const record = Object.defineProperty(
      { period: DAY },
      "rate",
      flip("43", "99")
    )
    const op = Object.defineProperties(
      { mode: "merge" },
      {
        filter: flip(FILTER, {}),
        records: flip([record], []),
        expected: flip([rateRow("41")], []),
      }
    )
    const m = writer.writeRecords(RATES, [op as never])
    expect(await m.settled).toMatchObject({ ok: true })
    expect(sent()).toMatchObject([
      {
        operation: {
          filter: { org_col: FILTER.org, currency_col: "USD" },
          records: [{ period_col: DAY, rate_col: "43" }],
          expected: [{ period_col: DAY, rate_col: "41" }],
        },
      },
    ])
  })

  it("the object of the caller is neither frozen nor changed", async () => {
    const { writer } = await opened()
    const seen = rateRow("41")
    const op = mergeRate("43", seen)
    await writer.writeRecords(RATES, [op]).settled
    expect(seen).toEqual(rateRow("41"))
    expect(op).toEqual(mergeRate("43", rateRow("41")))
    expect([seen, op, op.records, op.filter].some(Object.isFrozen)).toBe(false)
  })

  const throwing = Object.defineProperty({ mode: "merge" }, "filter", {
    enumerable: true,
    get: () => {
      throw new Error("no")
    },
  })
  const good = mergeRate("43", rateRow("41"))
  it.each<[string, unknown]>([
    // Копія `Map` порожня: заміна з нею мовчки стерла б записи.
    ["a filter that is a Map", { ...good, filter: new Map([["org", "x"]]) }],
    ["a record that is a Map", { ...good, records: [new Map()] }],
    ["an expected record that is a Map", { ...good, expected: [new Map()] }],
    ["a field without a copy", { ...good, records: [{ rate: new Date() }] }],
    ["a getter that throws", throwing],
  ])("%s has no full copy", async (_, op) => {
    const { writer, sent } = await opened()
    expect(() => writer.writeRecords(RATES, [op as never])).toThrow(
      expect.objectContaining({ code: "data.value-not-copyable" })
    )
    expect(sent()).toEqual([])
  })

  it("input that is no operation gets the code of its form", async () => {
    const { writer, sent } = await opened()
    for (const operations of [undefined, [], [null], good])
      expect(() => writer.writeRecords(RATES, operations as never)).toThrow(
        expect.objectContaining({ code: "data.perform-payload-invalid" })
      )
    expect(() => writer.writeRecords("Catalog.Task", [good])).toThrow(
      expect.objectContaining({ code: "data.unknown-object" })
    )
    expect(sent()).toEqual([])
  })
})
