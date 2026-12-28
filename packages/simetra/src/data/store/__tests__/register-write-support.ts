import type { RegisterWriteOperation } from "../types"
import type { FakeSource } from "../testing/fake-source"
import {
  KERNEL_HASH,
  catalogEntryAttribute,
  catalogEntryRecords,
} from "../../../model/runtime/__tests__/entries"
import type { ResultSpec } from "../result-view"
import { S } from "./core-support"

/** Незалежний регістр із записом: курси організації за валютою й періодом. */
export const RATES = "InformationRegister.Rates"

const column = (
  name: string,
  over: Partial<Parameters<typeof catalogEntryAttribute>[0]> = {}
) =>
  catalogEntryAttribute({
    ...{ name, column: `${name}_col`, type: "String", required: false },
    ...over,
  })

const COLUMNS = [
  column("org", { type: "Ref", required: true }),
  column("currency"),
  column("period", { type: "DateTime", required: true }),
  column("rate", { type: "Numeric" }),
  column("note"),
]

export const rates = catalogEntryRecords({
  fields: [
    { ...COLUMNS[1]!, role: "dimension" },
    { ...COLUMNS[3]!, role: "resource" },
    { ...COLUMNS[4]!, role: "attribute" },
  ],
  periodicity: "Day",
  records: {
    columns: COLUMNS,
    key: ["org_col", "currency_col", "period_col"],
  },
  virtualTables: [
    {
      kind: "sliceLast",
      parameters: ["at"],
      columns: COLUMNS,
      key: ["org_col", "currency_col"],
    },
  ],
  kernelHash: KERNEL_HASH,
})

/** Сусідній регістр: його виглядів запис курсів не читає. */
export const LIMITS = "InformationRegister.Limits"
export const limits = catalogEntryRecords({
  ...rates,
  id: "00000000-0000-4000-8000-0000000000ea",
  name: "Limits",
  kindLabel: "limits",
})

/** Регістр без операції `write`: `kernelHash` у ньому немає. */
export const READ_ONLY = "InformationRegister.ReadOnly"
export const readOnly = (() => {
  const { kernelHash, ...rest } = rates
  void kernelHash
  return {
    ...rest,
    id: "00000000-0000-4000-8000-0000000000eb",
    name: "ReadOnly",
    kindLabel: "read-only",
  }
})()

export const DAY = "2026-12-22T00:00:00.000000Z"
export const NEXT_DAY = "2026-12-23T00:00:00.000000Z"

/** Запис, яким його показує вигляд: усі поля. */
export const rateRow = (rate: string, over: Record<string, unknown> = {}) => ({
  ...{ org: S, currency: "USD", period: DAY, rate, note: "bank" },
  ...over,
})

export const FILTER = { org: S, currency: "USD" }

export const setRates = (
  fake: FakeSource,
  ...rows: readonly Record<string, unknown>[]
) => fake.setRegisterRows(RATES, "records", rows)

/** Правка одного поля запису дня: базою стоїть те, що бачив автор. */
export const mergeRate = (
  rate: string,
  ...expected: readonly Record<string, unknown>[]
): RegisterWriteOperation => ({
  mode: "merge",
  filter: FILTER,
  records: [{ period: DAY, rate }],
  expected,
})

export const ratesView = (over: Partial<ResultSpec> = {}): ResultSpec => ({
  ...{ kind: "result", object: RATES, source: "records" },
  ...over,
})
