import { expect, it } from "vitest"
import type { CatalogEntryReport } from "simetra/model"
import { catalogIndex } from "../../../model/runtime"
import {
  catalogEntry,
  catalogEntryAttribute,
} from "../../../model/runtime/__tests__/entries"
import { fieldTitle } from "../report-fields"
import { BUYER, REPORT, TARGET, catalog } from "./sheet-examples"

// Назва поля звіту: оголошене зветься своєю назвою, шлях — складеною.

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const [GROUP, OWNER, CODE, DECLARED] = [id(61), id(62), id(63), id(64)]
const refTo = (object: string) => ({
  ...{ type: "Ref" as const, ref: { object, constraint: "fk" } },
})
const index = catalogIndex(
  [
    catalogEntry({
      ...TARGET,
      attributes: [
        catalogEntryAttribute({
          ...{ id: GROUP, name: "group", title: { uk: "Група", en: "Group" } },
          ...refTo(id(43)),
        }),
        catalogEntryAttribute({
          ...{ id: OWNER, name: "owner", title: { en: "Owner" } },
          ...refTo(id(43)),
        }),
        // Без назви: людина бачить ім'я.
        {
          ...catalogEntryAttribute({ id: CODE, name: "code" }),
          title: undefined,
        } as never,
      ],
    }),
  ],
  [...catalog.registerById.values()]
)
const declared = (...steps: string[]): CatalogEntryReport => ({
  ...REPORT,
  fields: [
    {
      ...{ id: DECLARED, name: "family", title: { en: "Family" } },
      from: [
        {
          source: REPORT.sources[0]!.id,
          ...{ attribute: "buyer", dimension: BUYER },
          ...(steps.length === 0
            ? {}
            : {
                through: steps.map((attribute) => ({
                  ...{ object: TARGET.id, attribute },
                })),
              }),
        },
      ],
    },
  ],
})
const titleOf = (
  field: string,
  report = REPORT,
  options: Parameters<typeof fieldTitle>[2] = { locale: "en" }
) => fieldTitle({ report, catalog: index }, { field }, options)
const way = (...names: string[]) => [BUYER, ...names].join("/")

it("a path is the title of the dimension and of every attribute after it", () => {
  expect(titleOf(way(GROUP, OWNER, CODE))).toMatch(/\.Group\.Owner\.code$/)
  expect(titleOf(BUYER)).not.toContain(".")
})

// Мутації: перший збіг замість найдовшого; початок без його кроку.
it("the longest declared start gives its title", () => {
  expect(titleOf(way(GROUP, OWNER), declared(GROUP))).toBe("Family.Owner")
  expect(titleOf(way(GROUP, OWNER), declared())).toBe("Family.Group.Owner")
  expect(titleOf(way(GROUP), declared(GROUP))).toBe("Family")
  const both = declared()
  both.fields.push({
    ...declared(GROUP).fields[0]!,
    ...{ id: id(65), name: "near", title: { en: "Near" } },
  })
  expect(titleOf(way(GROUP, OWNER), both)).toBe("Near.Owner")
})

it("the texts are those of the person and of the application", () => {
  expect(
    titleOf(way(GROUP, OWNER), REPORT, {
      locale: "uk",
      translate: (key) =>
        key === "catalog.Catalog.Buyer.owner" ? "Господар" : undefined,
    })
  ).toMatch(/\.Група\.Господар$/)
})

it("what the report does not have is said in words, not by its id", () => {
  expect(titleOf(way(id(99)))).toBe("Unavailable field")
  expect(titleOf(id(99))).toBe("Unavailable field")
})
