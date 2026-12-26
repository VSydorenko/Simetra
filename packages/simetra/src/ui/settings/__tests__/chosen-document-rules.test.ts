import { beforeAll, expect, it } from "vitest"
import type { RowView } from "simetra/data"
import { catalogIndex } from "simetra/model"
import { chosenDocuments } from "../chosen-document-rules"
import { documentFields, type DocumentFields } from "../documents"
import { documentsCatalog, documentsEntry } from "./documents.support"

/** Який документ чинний: правило над рядками, без React (#1406). */

const TARGET = "00000000-0000-4000-8000-0000000000f1"

let fields: DocumentFields
beforeAll(async () => {
  const entry = documentsEntry(await documentsCatalog())
  fields = documentFields(catalogIndex([entry]))!
})

const row = (id: string, updatedAt: string, values = {}) =>
  ({
    key: id,
    version: 1,
    state: "synced",
    values: {
      description: id,
      documentKind: "defaultVariant",
      target: TARGET,
      deletionMark: false,
      updatedAt,
      ...values,
    },
  }) as unknown as RowView

it.each<[string, RowView[], string[]]>([
  [
    "the one changed last, whatever its id and place",
    [
      row("b", "2031-01-01T00:00:01Z"),
      row("a", "2031-01-01T00:00:03Z"),
      row("c", "2031-01-01T00:00:02Z"),
    ],
    ["a", "c", "b"],
  ],
  [
    "of one moment the larger id",
    [row("a", "2031-01-01T00:00:01Z"), row("b", "2031-01-01T00:00:01Z")],
    ["b", "a"],
  ],
  // Той самий момент сервер пише з дробом змінної довжини, а `Date` мікросекунд
  // не має.
  [
    "a microsecond later is later",
    [
      row("b", "2031-01-01T00:00:00.1Z"),
      row("a", "2031-01-01T00:00:00.100001Z"),
    ],
    ["a", "b"],
  ],
  [
    "a deleted one, another kind and another target are left out",
    [
      row("a", "2031-01-01T00:00:01Z"),
      row("b", "2031-01-01T00:00:02Z", { deletionMark: true }),
      row("c", "2031-01-01T00:00:03Z", { documentKind: "note" }),
      row("d", "2031-01-01T00:00:04Z", { target: "x" }),
    ],
    ["a"],
  ],
])("%s", (_, rows, expected) => {
  const items = chosenDocuments(rows, fields, "defaultVariant", TARGET)
  expect(items.map(({ id }) => id)).toEqual(expected)
})
