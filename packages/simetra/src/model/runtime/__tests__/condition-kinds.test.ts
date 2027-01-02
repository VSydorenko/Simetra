import { describe, expect, it } from "vitest"
import type { CatalogEntry, CatalogEntryAttribute } from "../catalog"
import { pickableTarget } from "../condition-kinds"
import { catalogIndex } from "../mapping"
import { ORGANIZATION_ID, catalogEntry, catalogEntryAttribute } from "./entries"

const TARGET_ID = "00000000-0000-4000-8000-000000000301"

const target = (overrides: Partial<CatalogEntry> = {}): CatalogEntry =>
  catalogEntry({
    id: TARGET_ID,
    name: "Client",
    presentation: { attribute: "label" },
    tabularSections: [],
    attributes: [
      catalogEntryAttribute({ name: "label", column: "label", maxLength: 10 }),
    ],
    ...overrides,
  })
const plain = catalogEntryAttribute({
  name: "client",
  column: "client_id",
  type: "Ref",
  ref: { object: TARGET_ID, constraint: "task_client_id_fkey" },
})
const same = target()

describe("pickableTarget", () => {
  const index = (entry: CatalogEntry) => catalogIndex([entry])
  const presenting = (overrides: Partial<CatalogEntryAttribute>) =>
    target({
      attributes: [
        catalogEntryAttribute({ name: "label", column: "label", ...overrides }),
      ],
    })

  it("ціль посилання з текстовим представленням", () => {
    expect(pickableTarget(plain, index(same))).toBe(same)
  })

  it.each<[string, CatalogEntryAttribute, CatalogEntry]>([
    [
      "не посилання на об'єкт (перерахування, масив, пара)",
      { ...plain, ref: undefined },
      same,
    ],
    ["ціль поза каталогом", plain, target({ id: ORGANIZATION_ID })],
    ["ціль без представлення", plain, target({ presentation: undefined })],
    ["представлення без реквізиту", plain, target({ attributes: [] })],
    [
      "числове представлення",
      plain,
      presenting({ type: "Integer", maxLength: undefined }),
    ],
    ["ліниве представлення", plain, presenting({ load: "lazy" })],
  ])("не вибирають: %s", (_, attribute, entry) => {
    expect(pickableTarget(attribute, index(entry))).toBeUndefined()
  })
})
