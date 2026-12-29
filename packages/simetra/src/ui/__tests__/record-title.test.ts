// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { afterEach, expect, it } from "vitest"
import type { CatalogEntry } from "simetra/model"
import type { ShownRow } from "simetra/ui/model"
import { testCatalog } from "../../data/store/testing/test-runtime"
import {
  OBJECT_ID,
  catalogEntry,
  catalogEntryAttribute,
} from "../../model/runtime/__tests__/entries"
import { standardElementId } from "../../model/schemas"
import { CatalogProvider } from "../catalog"
import { useRecordTitle } from "../record-title"

afterEach(cleanup)

// Ім'я реквізиту залежить від стилю проєкту: назву складає id, а не воно.
const standard = (logicalName: string, type: "String" | "DateTime") =>
  catalogEntryAttribute({
    id: standardElementId(OBJECT_ID, { logicalName }),
    ...{ name: `doc_${logicalName}`, column: logicalName, type },
  })
const document = catalogEntry({
  attributes: [
    standard("number", "String"),
    standard("date", "DateTime"),
    catalogEntryAttribute({ name: "title", column: "title" }),
  ],
  presentation: { attribute: "doc_number" },
})
const catalogObject = catalogEntry({ presentation: { attribute: "title" } })
const titled = { ...document, presentation: { attribute: "title" } }

const named = (
  entry: CatalogEntry,
  values: Record<string, unknown> | undefined,
  state = "synced"
) => {
  const shown =
    values === undefined
      ? undefined
      : ({ key: "k", state, values } as unknown as ShownRow)
  function Name() {
    return useRecordTitle()(shown, entry) ?? "—"
  }
  const catalog = { ...testCatalog([entry]), timezone: "Europe/Kyiv" }
  return render(
    createElement(CatalogProvider, { catalog }, createElement(Name))
  ).container.textContent
}

// 22:30 UTC — уже наступний день у поясі проєкту.
const doc_date = "2026-12-20T22:30:00Z"
it.each<[string, CatalogEntry, Record<string, unknown> | undefined, string]>([
  [
    "номер і день",
    document,
    { doc_number: "0123", doc_date },
    "No. 0123 dated 2026-12-21",
  ],
  [
    "без номера",
    document,
    { doc_number: null, doc_date },
    "Without a number dated 2026-12-21",
  ],
  [
    "номер із самих пробілів",
    document,
    { doc_number: " ", doc_date },
    "Without a number dated 2026-12-21",
  ],
  ["номер ще не прочитано", document, { doc_date }, "Untitled"],
  [
    "назву дав застосунок",
    titled,
    { title: "Own", doc_number: "1", doc_date },
    "Own",
  ],
  ["довідник", catalogObject, { title: "Bolt" }, "Bolt"],
  ["довідник без назви", catalogObject, { title: null }, "Untitled"],
  ["назва із самих пробілів", catalogObject, { title: "  " }, "Untitled"],
  ["рядок не показано", document, undefined, "—"],
])("%s", (_, entry, values, expected) => {
  expect(named(entry, values)).toBe(expected)
})

it.each([
  ["pending", "Bolt"],
  ["hidden", "—"],
  ["removed", "—"],
])("a %s row: %s", (state, expected) => {
  expect(named(catalogObject, { title: "Bolt" }, state)).toBe(expected)
})
