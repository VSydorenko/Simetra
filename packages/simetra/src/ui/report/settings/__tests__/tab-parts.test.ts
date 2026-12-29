// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import type * as DataReact from "simetra/data/react"
import type { ReportSettings } from "simetra/model"
import { afterEach, expect, it, vi } from "vitest"
import { clientCatalog } from "../../../../data/__tests__/support"
import { CatalogProvider } from "../../../catalog"
import {
  BUYER,
  BUYER_TITLE,
  CLIENT,
  QUANTITY,
  REPORT,
  TARGET,
  catalog,
} from "../../__tests__/sheet-examples"
import { useGroupTitles, useTableNames } from "../tab-parts"

const rights = vi.hoisted(() => ({ denied: "" }))
vi.mock("simetra/data/react", async (real) => ({
  ...(await real<typeof DataReact>()),
  useCanEach: (_: string, targets: readonly { object: string }[]) =>
    targets.map(({ object }) =>
      object === rights.denied ? "denied" : "allowed"
    ),
}))
afterEach(cleanup)

const PATH = `${BUYER}/${BUYER_TITLE}`
const CATALOG = {
  ...clientCatalog(),
  objects: [...catalog.byId.values(), TARGET],
  registers: [...catalog.registerById.values()],
}
const settings = {
  parts: [{ rows: [{ field: PATH }] }, { rows: [{ field: CLIENT }] }],
  measures: [QUANTITY],
} as unknown as ReportSettings

function seen(denied: string) {
  rights.denied = denied
  let found: unknown
  const screen = {
    entry: REPORT,
    titleOf: ({ name }: { name: string }) => name,
  }
  function Probe() {
    const titleOf = useGroupTitles(screen)
    const names = useTableNames(screen, { settings } as never)
    found = [titleOf({ field: PATH }), ...names.map(({ title }) => title)]
    return null
  }
  render(
    createElement(CatalogProvider, { catalog: CATALOG }, createElement(Probe))
  )
  return found
}

// Мутація: назва не питає прав — рядок дерева каже «недоступне», а список над ним
// називає закрите.
it("a field behind a closed object is unavailable everywhere in the window", () => {
  expect(seen("")).toEqual(["buyer.title", "List: buyer.title", "List: Client"])
  expect(seen("Catalog.Buyer")).toEqual([
    "Unavailable field",
    "List: Unavailable field",
    "List: Client",
  ])
})
