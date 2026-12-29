import type { ReportNode } from "simetra/model"
import { expect, it } from "vitest"
import {
  BUYER,
  CLIENT,
  QUANTITY,
  REPORT,
  STORE,
  catalog,
} from "../../__tests__/sheet-examples"
import { settingsRefusals } from "../settings-refusals"

const VARIANT = "00000000-0000-4000-8000-000000000101"
const report = {
  ...REPORT,
  variants: [
    {
      ...{ id: VARIANT, name: "main", measures: [QUANTITY] },
      parts: [{ rows: [{ field: CLIENT }] }],
    },
  ],
} as typeof REPORT
const refused = (
  rows: ReportNode[],
  order: { by: string }[] = [],
  filtered: string[] = []
) =>
  settingsRefusals(
    { report, catalog },
    {
      ...{ variant: VARIANT, period: { from: null, to: null } },
      ...{ parts: [{ rows }], measures: [QUANTITY] },
      filters: filtered.map((attribute) => ({
        where: { attribute, op: "eq" as const, value: "x" },
      })),
      order: order.map(({ by }) => ({ by, direction: "asc" as const })),
    },
    [],
    (key) => key
  ).map(({ path, text }) => [path.join("."), text])

it("takes what the report takes", () => {
  expect(refused([{ field: CLIENT, rows: [{ field: STORE }] }])).toEqual([])
})

// Мутація: форма судить копію, а не її канонічний вигляд.
it("one field under two names is refused at its place", () => {
  const { dimension } = REPORT.fields.find(({ id }) => id === CLIENT)!.from[0]!
  expect(dimension).not.toBe(CLIENT)
  expect(refused([{ field: CLIENT, rows: [{ field: dimension! }] }])).toEqual([
    ["parts.0.rows.0.rows.0.field", "report.sameField"],
  ])
})

it("a path that leads nowhere is an unavailable field, in the rows, the order and the filters", () => {
  const gone = `${BUYER}/${VARIANT}`
  expect(refused([{ field: gone }], [{ by: gone }], [gone])).toEqual([
    ["parts.0.rows.0.field", "report.unavailable"],
    ["order.0.by", "report.unavailable"],
    ["filters.0.where.attribute", "report.unavailable"],
  ])
})
