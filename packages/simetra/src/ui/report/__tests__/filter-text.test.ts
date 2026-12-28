// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import type { Filter } from "simetra/model"
import { afterEach, expect, it } from "vitest"
import { testCatalog } from "../../../data/store/testing/test-runtime"
import { CatalogProvider } from "../../catalog"
import { FilterText } from "../filter-text"

afterEach(cleanup)

const KEY = "00000000-0000-4000-8000-000000000001"
const except = (value: unknown[]): Filter => ({
  or: [
    { attribute: "a", op: "isNull" },
    { not: { attribute: "a", op: "in", value } },
  ],
})
it.each<[string, Filter, string]>([
  ["a key", { attribute: "a", op: "eq", value: KEY }, "no access"],
  ["keys", { attribute: "a", op: "in", value: [KEY] }, "no access"],
  ["all but a key", except([KEY]), "no access"],
  ["a number", { attribute: "a", op: "gt", value: 12.5 }, "12.5"],
  ["dates", { attribute: "a", op: "in", value: ["2026-12-05"] }, "2026-12-05"],
  ["all but numbers", except([1, 2]), "1, 2"],
])("a field out of the catalog, %s", (_, filter, shown) => {
  const { container } = render(
    createElement(
      CatalogProvider,
      { catalog: testCatalog([]) },
      createElement(FilterText, {
        filter,
        fieldOf: () => ({ title: "Client", attribute: undefined }),
      })
    )
  )
  expect(container.textContent).toMatch(/^Client/)
  expect(container.textContent!.endsWith(` ${shown}`)).toBe(true)
  expect(container.textContent).not.toContain(KEY)
})
