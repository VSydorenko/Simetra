import { catalogIndex } from "simetra/model"
import { expect, it } from "vitest"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { carrierAsRef, pairAsRef, scopeRoot } from "../record-names"

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const KIND = id(90)
const root = catalogEntry({ id: id(1), kind: "Catalog", name: "Company" })
const company = { ...root, scopeKindId: KIND, scopeColumn: root.key }
const catalog = catalogIndex([
  company,
  catalogEntry({ id: id(2), kind: "Catalog", name: "Goods" }),
])

it("the scope carrier is shown as a reference to the root of its kind", () => {
  const carrier = catalogEntryAttribute({ type: "UUID", service: true })
  expect(scopeRoot(catalog, KIND)?.name).toBe("Company")
  expect(carrierAsRef(carrier, catalog, KIND)).toMatchObject({
    ...{ type: "Ref", ref: { object: company.id } },
  })
  // Корінь — чужа таблиця: у каталозі його немає.
  expect(carrierAsRef(carrier, catalog, id(91))).toBe(carrier)
  const own = catalogEntryAttribute({ type: "UUID" })
  expect(carrierAsRef(own, catalog, KIND)).toBe(own)
})

it("a pair is shown as a reference to its own object", () => {
  expect(
    pairAsRef(catalog, { type: "Catalog.Goods", id: id(7) })
  ).toMatchObject({ attribute: { ref: { object: id(2) } }, value: id(7) })
  expect(
    pairAsRef(catalog, { type: "Catalog.Gone", id: id(7) })
  ).toBeUndefined()
  expect(pairAsRef(catalog, null)).toBeUndefined()
})
