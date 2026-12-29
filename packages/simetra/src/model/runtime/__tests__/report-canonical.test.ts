import { describe, expect, it } from "vitest"
import type { CatalogEntryReport } from "../catalog-report"
import { REPORT_FIELD_CHARS, reportSettingsSchema } from "../report"
import {
  canonicalReportChoice,
  canonicalReportSettings,
} from "../report-canonical"
import { fittingReportChoice, reportVariantBodySchema } from "../report-variant"
import { catalogEntryAttribute } from "./entries"

// Канонічна форма: оголошене поле й шлях тими самими кроками звуться однаково, де б
// їх не названо, а повтор судять після неї.

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`
const [ITEM, PRODUCT, GROUP, NAME] = [id(1), id(11), id(21), `${id(1)}#name`]
const [BY_GROUP, STORE, SUM, SOURCE] = [id(31), id(32), id(33), id(5)]
const DECLARED = `${PRODUCT}/${GROUP}`
const OTHER = id(34)
const FREE = `${PRODUCT}/${GROUP}/${NAME}`

const report: Pick<
  CatalogEntryReport,
  "sources" | "fields" | "measures" | "variants"
> = {
  sources: [{ id: SOURCE, name: "stock", register: id(3) }],
  fields: [
    {
      ...{ id: BY_GROUP, name: "group" },
      from: [
        {
          ...{ source: SOURCE, attribute: "product", dimension: PRODUCT },
          through: [{ object: ITEM, attribute: GROUP }],
        },
      ],
    },
    { id: STORE, name: "store", from: [{ source: SOURCE, attribute: "org" }] },
  ],
  measures: [{ id: SUM, name: "sum", formula: { type: "number", value: "1" } }],
  variants: [{ id: id(40) }] as CatalogEntryReport["variants"],
}

const eq = (attribute: string) => ({
  attribute,
  op: "eq" as const,
  value: "a",
})
/** Своє поля, де кожен перелік називає поле `ref`. */
const ownOf = (ref: string) => ({
  order: [{ by: ref, direction: "asc" as const }],
  off: [{ where: { not: eq(ref) } }],
  format: [{ when: eq(ref), style: "green" as const }],
})
/** Вибране, де кожен перелік називає поле `ref`. */
const choiceOf = (ref: string) => ({
  settings: {
    variant: id(40),
    period: { from: null, to: null },
    parts: [
      {
        title: "Kept",
        rows: [
          {
            field: STORE,
            rows: [{ field: ref, ...ownOf(ref) }],
          },
          // Лише серед інших полів рядка, і тут воно теж має одне ім'я.
          { field: OTHER, with: [{ field: ref }] },
        ],
        format: ownOf(ref).format,
        filters: [{ where: { and: [eq(STORE), { not: eq(ref) }] } }],
        order: [{ by: ref, direction: "asc" as const }],
        off: [{ where: eq(ref) }],
      },
      { rows: [], cols: [{ field: ref, ...ownOf(ref) }], measures: [SUM] },
    ],
    measures: [SUM],
    filters: [{ where: { or: [eq(ref), eq(STORE)] } }],
    order: [{ by: ref, direction: "desc" as const }],
  },
  off: [{ where: eq(ref) }],
  look: {
    screen: [ref],
    view: {
      ...{ palette: "blue" as const, layout: "steps" as const },
      total: "top" as const,
    },
    format: [{ when: eq(ref), style: "red" as const }],
  },
})
const columns = new Map(
  [BY_GROUP, STORE, OTHER, FREE].map((one) => [
    one,
    catalogEntryAttribute({ name: one, type: "String" }),
  ])
)

describe("the one form of a field", () => {
  // Мутація на кожен перелік: `ref` лишається шляхом.
  it("a path of a declared field is its id wherever it is named", () => {
    const text = (value: unknown) => JSON.stringify(value)
    const got = canonicalReportChoice(report, choiceOf(DECLARED))
    // Текстом: порядок ключів теж той самий.
    expect(text(got)).toBe(text(choiceOf(BY_GROUP)))
    expect(
      text(canonicalReportSettings(report, choiceOf(DECLARED).settings))
    ).toBe(text(choiceOf(BY_GROUP).settings))
  })

  it("any other path stays, and what is absent does not appear", () => {
    expect(canonicalReportChoice(report, choiceOf(FREE))).toEqual(
      choiceOf(FREE)
    )
    const bare = { filters: undefined, parts: [{ rows: [] }] }
    expect(canonicalReportSettings(report, bare)).toEqual(bare)
  })

  it("a repeat under two names is seen after it, at its place", () => {
    const { settings } = choiceOf(FREE)
    const parts = [
      { rows: [{ field: BY_GROUP, rows: [{ field: DECLARED }] }] },
      { rows: [{ field: DECLARED }], cols: [{ field: BY_GROUP }] },
      { rows: [{ field: BY_GROUP, with: [{ field: DECLARED }] }] },
    ]
    const twice = { ...settings, parts, filters: [], order: [] }
    expect(reportSettingsSchema.safeParse(twice).success).toBe(true)
    expect(
      reportSettingsSchema
        .safeParse(canonicalReportSettings(report, twice))
        .error!.issues.map((issue) => [
          issue.path.join("."),
          issue.code === "custom" && issue.params!.rule,
        ])
    ).toEqual([
      ["parts.0.rows.0.rows.0.field", "report.duplicate"],
      ["parts.1.cols.0.field", "report.duplicate"],
      ["parts.2.rows.0.with.0.field", "report.duplicate"],
    ])
  })
})

describe("a kept choice with a path", () => {
  it("is read in the one form, and nothing of it is called moved", () => {
    const got = fittingReportChoice(report, columns, choiceOf(DECLARED))
    expect(got).toMatchObject(choiceOf(BY_GROUP))
    expect([got.gone, got.moved, got.stuck]).toEqual([[], new Map(), []])
  })

  it("a repeat that the one form brings to light is taken once", () => {
    const kept = choiceOf(FREE)
    const got = fittingReportChoice(report, columns, {
      settings: {
        ...kept.settings,
        parts: [{ rows: [{ field: BY_GROUP, rows: [{ field: DECLARED }] }] }],
        order: [
          { by: DECLARED, direction: "asc" },
          { by: BY_GROUP, direction: "desc" },
        ],
      },
      look: { ...kept.look, screen: [DECLARED, BY_GROUP] },
    })
    expect(got.settings.parts).toEqual([{ rows: [{ field: BY_GROUP }] }])
    expect(got.settings.order).toEqual([{ by: BY_GROUP, direction: "asc" }])
    expect(got.look!.screen).toEqual([BY_GROUP])
  })

  // Крок шляху прибрано: колонки за ним немає.
  it("a path with a gone step is a gone field, and its filter in force stops the report", () => {
    const without = new Map([...columns].filter(([one]) => one !== FREE))
    const kept = choiceOf(FREE)
    const got = fittingReportChoice(report, without, {
      ...kept,
      settings: {
        ...kept.settings,
        parts: [
          { rows: [{ field: FREE, rows: [{ field: STORE }] }] },
          kept.settings.parts[1]!,
        ],
      },
    })
    expect(got.settings.parts).toEqual([
      { rows: [{ field: STORE }] },
      { rows: [], measures: [SUM] },
    ])
    expect(got.settings.order).toEqual([])
    expect(got.stuck).toEqual(kept.settings.filters)
    expect([got.off, got.look!.screen, got.look!.format]).toEqual([[], [], []])
    expect(got.gone).toEqual([FREE])
  })
})

describe("the reference to a field in the settings", () => {
  const standard = `${ITEM}#parent`
  const rulesOf = (field: string) => {
    const { settings } = choiceOf(field)
    // Документ серед інших полів рядка не стоїть: це судять в іншому місці.
    settings.parts[0]!.rows.length = 1
    return [
      ...new Set(
        reportSettingsSchema
          .safeParse(settings)
          .error?.issues.map(
            (issue) => issue.code === "custom" && issue.params?.rule
          )
      ),
    ]
  }

  it.each([
    ["a declared field", BY_GROUP],
    ["a standard field", `${id(4)}#recorder`],
    ["six names", [PRODUCT, ...Array(5).fill(standard)].join("/")],
  ])("takes %s", (_, ref) => {
    expect(rulesOf(ref)).toEqual([])
  })

  it.each([
    [
      "seven names",
      [PRODUCT, ...Array(6).fill(standard)].join("/"),
      "report.path-length",
    ],
    ["a standard field with more names", `${id(4)}#period/${GROUP}`, undefined],
    ["a standard attribute as the first name", standard, undefined],
    ["a name that is no id", `${PRODUCT}/group`, undefined],
    ["an empty name", `${PRODUCT}/`, undefined],
    ["a word", "product", undefined],
  ])("refuses %s", (_, ref, rule) => {
    expect(rulesOf(ref)).toEqual([rule])
  })

  // Мутація: межа ключа лишилась 200 знаків.
  it("a saved variant names the longest path", () => {
    const longest = [
      PRODUCT,
      ...Array<string>(5).fill(`${ITEM}#${"a".repeat(63)}`),
    ].join("/")
    expect(longest).toHaveLength(REPORT_FIELD_CHARS)
    const { settings, look } = choiceOf(longest)
    expect(
      reportVariantBodySchema.safeParse({
        ...{ kind: "reportVariant", format: 1, settings, look },
        names: { [longest]: "Name" },
      }).error
    ).toBeUndefined()
  })
})
