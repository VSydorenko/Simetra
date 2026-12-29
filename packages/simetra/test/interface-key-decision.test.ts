import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  FORM_ELEMENT_TYPES,
  presentationSchema,
  projectSchema,
  subsystemItemSchema,
  subsystemSchema,
} from "simetra/model"
import { NOT_SHOWN_YET } from "../src/compiler/interface/not-shown"
import { ANY_KEY, schemaPaths } from "./schema-paths"

/**
 * Кожен ключ оголошень екрана має рішення: або його читає екран
 * (`READ_BY_SCREEN`), або розробник дістає попередження
 * (`interface.not-shown-yet`). Новий ключ схеми без рішення тут червоний:
 * інакше його приймали б мовчки, а на екрані він нічого не робив би.
 *
 * Межа: тест змушує вирішити, а не доводить читача. Рядок `READ_BY_SCREEN`
 * додають, коли читач у `src/ui` чи `src/shell` справді є.
 */
const ELEMENTS = "presentation.form.elements"
const READ_BY_SCREEN: ReadonlySet<string> = new Set([
  "presentation.icon",
  "presentation.singularTitle",
  "presentation.openMode",
  "presentation.form",
  "presentation.form.arrangement",
  "presentation.form.threshold",
  ELEMENTS,
  `${ELEMENTS}.type`,
  `${ELEMENTS}.id`,
  `${ELEMENTS}.title`,
  `${ELEMENTS}.children`,
  `${ELEMENTS}.attribute`,
  `${ELEMENTS}.readOnly`,
  `${ELEMENTS}.section`,
  `${ELEMENTS}.object`,
  `${ELEMENTS}.object.kind`,
  `${ELEMENTS}.object.name`,
  `${ELEMENTS}.report`,
  `${ELEMENTS}.report.kind`,
  `${ELEMENTS}.report.name`,
  `${ELEMENTS}.field`,
  `${ELEMENTS}.variant`,
  `${ELEMENTS}.text`,
  // Ключі самих елементів `slot` і `component`: про них каже рядок типу.
  `${ELEMENTS}.key`,
  `${ELEMENTS}.component`,
  `${ELEMENTS}.params`,
  `${ELEMENTS}.params.${ANY_KEY}`,
  "presentation.list",
  "presentation.list.columns",
  "presentation.list.sort",
  "presentation.list.sort.attribute",
  "presentation.list.sort.direction",
  "title",
  "items",
  "items.type",
  "items.object",
  "items.object.kind",
  "items.object.name",
  "items.subsystem",
  "items.subsystem.kind",
  "items.subsystem.name",
  // Ключі самих пунктів `command` і `page`: про них каже рядок типу.
  "items.command",
  "items.page",
  // Заголовок файлу: тотожність, а не вигляд.
  "$schema",
  "id",
  "kind",
  "name",
])

/** Рядок таблиці покриває й усе під своїм ключем. */
const warned = (path: string) =>
  Object.keys(NOT_SHOWN_YET).some(
    (key) => path === key || path.startsWith(`${key}.`)
  )

/** `form.elements.children` рекурсивний: шлях дитини — шлях елемента. */
const paths = (schema: z.core.$ZodType, root: string): string[] => [
  ...new Set(
    schemaPaths(schema, root).map((path) =>
      path.replace(/^\./, "").replace(/(\.elements)(?:\.children)+(?=\.)/, "$1")
    )
  ),
]

const undecided = (found: readonly string[]) =>
  found.filter((path) => !READ_BY_SCREEN.has(path) && !warned(path))

const INTERFACE = projectSchema.shape.interface
const all = () => [
  ...paths(presentationSchema, "presentation"),
  ...paths(subsystemSchema, ""),
  ...paths(INTERFACE, "interface"),
]

describe("every key of a screen declaration has a decision", () => {
  it("is read by a screen or warned about", () => {
    const found = all()
    expect(found).toContain(`${ELEMENTS}.visibleWhen`)
    expect(undecided(found)).toEqual([])
  })

  it("no row outlives its key", () => {
    const found = new Set(all())
    const rows = [...READ_BY_SCREEN, ...Object.keys(NOT_SHOWN_YET)]
    expect(rows.filter((row) => !row.includes("[") && !found.has(row))).toEqual(
      []
    )
    expect([...READ_BY_SCREEN].filter((path) => path in NOT_SHOWN_YET)).toEqual(
      []
    )
  })

  it("a new key is undecided until somebody decides", () => {
    const baited = presentationSchema.extend({ zzNew: z.string().optional() })
    expect(undecided(paths(baited, "presentation"))).toEqual([
      "presentation.zzNew",
    ])
  })

  // Новий тип — не новий ключ, тож його рішення — окремий перелік.
  it("every element and item type has a decision", () => {
    const decided = (path: string, read: readonly string[]) =>
      [
        ...read,
        ...Object.keys(NOT_SHOWN_YET).flatMap((key) =>
          key.startsWith(`${path}[`) ? [key.slice(path.length + 1, -1)] : []
        ),
      ].sort()
    expect(
      decided(ELEMENTS, [
        "group",
        "tabs",
        "tab",
        "field",
        "table",
        "column",
        "relatedList",
        "report",
        "text",
      ])
    ).toEqual([...FORM_ELEMENT_TYPES].sort())
    expect(decided("items", ["object", "subsystem"])).toEqual(
      subsystemItemSchema.options.map((o) => o.shape.type.value).sort()
    )
  })
})
