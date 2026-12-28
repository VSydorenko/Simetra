// @vitest-environment jsdom
import { render } from "@testing-library/react"
import { createElement } from "react"
import { catalogIndex } from "simetra/model"
import { expect, it } from "vitest"
import { testCatalog } from "../../../data/store/testing/test-runtime"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { standardElementId } from "../../../model/schemas"
import { CatalogProvider } from "../../catalog"
import {
  carrierAsRef,
  pairAsRef,
  scopeRoot,
  useReportRecordName,
} from "../record-names"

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

// 22:30 UTC — уже наступний день у поясі проєкту.
it.each([
  ["of one kind", { ofPair: false }, "No. 7 dated 2026-12-21"],
  ["of several kinds", { ofPair: true }, "Sale No. 7 dated 2026-12-21"],
  ["without a date", { ofPair: true, date: undefined }, "Sale 7"],
  [
    "without a number",
    { ofPair: false, presentation: null },
    "Without a number dated 2026-12-21",
  ],
])("a document %s is called as its card", (_, over, expected) => {
  const standard = (logicalName: string, type: "String" | "DateTime") =>
    catalogEntryAttribute({
      id: standardElementId(id(3), { logicalName }),
      ...{ name: `doc_${logicalName}`, column: logicalName, type },
    })
  const entry = catalogEntry({
    ...{ id: id(3), kind: "Document", name: "Sale" },
    attributes: [standard("number", "String"), standard("date", "DateTime")],
    presentation: { attribute: "doc_number" },
  })
  function Name() {
    return useReportRecordName()({
      ...{ entry, key: id(7), presentation: "7" },
      ...{ date: "2026-12-20T22:30:00+00:00", ...over },
    })
  }
  const own = { ...testCatalog([entry]), timezone: "Europe/Kyiv" }
  expect(
    render(
      createElement(CatalogProvider, { catalog: own }, createElement(Name))
    ).container.textContent
  ).toBe(expected)
})
