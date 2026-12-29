// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import type * as DataReact from "simetra/data/react"
import type { ReportSettings } from "simetra/model"
import { afterEach, expect, it, vi } from "vitest"
import { clientCatalog } from "../../../../data/__tests__/support"
import { catalogEntryAttribute } from "../../../../model/runtime/__tests__/entries"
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
import { useFieldChoices, useStructureFaces } from "../use-structure"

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

// Мутація: закрите поле з коду лишається з назвою й без позначки.
it("the tree calls a field computed by code of a closed object unavailable, as a path through it", () => {
  const MARK = "00000000-0000-4000-8000-000000000201"
  const entry = {
    ...REPORT,
    fields: [
      ...REPORT.fields,
      {
        ...{ id: MARK, name: "mark" },
        computed: { of: BUYER, attribute: catalogEntryAttribute({ id: MARK }) },
      },
    ],
  } as unknown as typeof REPORT
  const faces = (denied: string) => {
    rights.denied = denied
    let found: unknown
    const screen = { entry } as Parameters<typeof useFieldChoices>[0]
    function Probe() {
      const faceOf = useStructureFaces(
        screen,
        useFieldChoices(screen),
        [],
        [],
        []
      )
      const pair = { field: CLIENT, with: [{ field: PATH }] }
      const own = { field: BUYER, with: [{ field: PATH }, { field: MARK }] }
      found = [{ field: MARK }, { field: PATH }, pair, own].map((field) => {
        const { name, refusal } = faceOf({
          ...{ kind: "field", key: field.field, field },
        } as Parameters<typeof faceOf>[0])
        return [name, refusal]
      })
      return null
    }
    render(
      createElement(CatalogProvider, { catalog: CATALOG }, createElement(Probe))
    )
    return found
  }
  expect(faces("")).toEqual([
    ["buyer.mark", undefined],
    ["buyer.title", undefined],
    ["Client, buyer.title", undefined],
    // Продовження поля того самого рядка його назви не повторює.
    ["buyer, title, mark", undefined],
  ])
  const gone = [
    "Unavailable field",
    "The field is not in the program any more or is closed to you.",
  ]
  // Закрите поле рядка не забирає назви решти його полів.
  expect(faces("Catalog.Buyer")).toEqual([
    ...[gone, gone, [`Client, ${gone[0]}`, gone[1]]],
    [expect.stringMatching(/, Unavailable field, Unavailable field$/), gone[1]],
  ])
})
