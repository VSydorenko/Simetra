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
it.each<[string, Filter]>([
  ["eq", { attribute: "a", op: "eq", value: KEY }],
  ["in", { attribute: "a", op: "in", value: [KEY] }],
  [
    "except",
    {
      or: [
        { attribute: "a", op: "isNull" },
        { not: { attribute: "a", op: "in", value: [KEY] } },
      ],
    },
  ],
])("a field out of the catalog, %s: «no access», no key", (_, filter) => {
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
  expect(container.textContent).toMatch(/^Client.* no access$/)
  expect(container.textContent).not.toContain(KEY)
})
