import { describe, expect, it } from "vitest"
import type { RuntimeAttribute } from "simetra/model"
import { documentOrder, documentPlaceText } from "../../src/server/read-balance"
import { withRollback } from "./connection"

const id = (first: string) => `${first}0000000-0000-4000-8000-000000000001`
const EARLY = "2025-03-12T08:00:00.000001Z"
const LATE = "2025-03-12T08:00:00.000002Z"

// Мітка другого виду починається міткою першого, а `id` першого — більший.
const DOCUMENTS: [moment: string, label: string, id: string][] = [
  [LATE, "Write_off", id("1")],
  [EARLY, "invoice correction", id("1")],
  [EARLY, "invoice", id("f")],
  [EARLY, "invoice", id("2")],
  [EARLY, "invoice_2", id("0")],
  [EARLY, "Write_off", id("e")],
]

const recorder = {
  column: "document",
  pair: { typeColumn: "label" },
} as unknown as RuntimeAttribute

describe("the place of a document in time", () => {
  // Залишок наростає за вікном, а рядки різних операторів стають за текстом.
  // Мутації: роздільник — пробіл; у тексті `id` перед міткою.
  it("sorts as text in the order of the window of the balance", async () => {
    const rows = await withRollback(async (client) => {
      const { rows } = await client.query<{ id: string; place: string }>(
        `SELECT t.document AS id, ${documentPlaceText("t.moment", recorder)} AS place
           FROM unnest($1::timestamptz[], $2::text[], $3::uuid[])
                AS t(moment, label, document)
          ORDER BY ${documentOrder("t.moment", recorder).join(", ")}`,
        [0, 1, 2].map((i) => DOCUMENTS.map((one) => one[i]))
      )
      return rows
    })
    expect(rows).toHaveLength(DOCUMENTS.length)
    expect(rows.map(({ id }) => id)).toEqual([
      ...[id("e"), id("2"), id("f"), id("1"), id("0"), id("1")],
    ])
    const byText = [...rows].sort((a, b) => (a.place < b.place ? -1 : 1))
    expect(byText).toEqual(rows)
  })
})
