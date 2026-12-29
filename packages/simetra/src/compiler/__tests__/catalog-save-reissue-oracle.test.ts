import { beforeAll, describe, expect, it } from "vitest"
import {
  commandCoreLayer,
  compileRights,
  GAUGE_FILE,
  policyDomain,
  runtimeValuesLayer,
  withSql,
  writeRoles,
  type Layer,
} from "./fixtures/rights"
import { uuid } from "./helpers"

/**
 * Оракул недосяжності «команда довідника × зсув колонок» (промоція §7.2).
 * Раннер деплою сам перевидає функції після кроків, тож зсув колонок у
 * теплій сесії на `<t>_save` недосяжний лише доти, доки кожна зміна набору чи
 * порядку колонок, які ядро віддає, міняє ТЕКСТ `<t>_save` (двигун бачить
 * різницю й замінює функцію). Виняток — нормалізована колонка пошуку: ядро її
 * не називає, тож текст стабільний. Тепла сесія після такої зміни пише, як
 * свіжа: це доводить клітинка в
 * `packages/designer/src/__tests__/deploy-reissue.db.test.ts`. typmod і
 * `required` набору колонок не чіпають — текст теж стабільний.
 */

type Json = Record<string, unknown>
type Edit = (gauge: Json) => void

const SAVE_FUNCTION =
  /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.gauge_save\(/g

const attributes = (g: Json) => g.attributes as Json[]
const attributeNamed = (g: Json, name: string) =>
  attributes(g).find((a) => a.name === name)!

interface Rendered {
  save: string
  tables: string
}

async function render(edit: Edit): Promise<Rendered> {
  const base = runtimeValuesLayer()
  edit(base[GAUGE_FILE] as Json)
  const layers: Layer[] = [writeRoles(), commandCoreLayer(), base]
  const result = await compileRights(withSql(policyDomain(...layers)))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  const model = result.model!
  // Рівно одна `CREATE … FUNCTION public.gauge_save(` з непорожнім тілом:
  // порожнє чи подвійне порівняння було б хибно зеленим. Текст одиниці — той
  // самий, що рендерить `renderDesiredState` (T2 з T1 не імпортується).
  const units = model.sqlUnits.filter((u) =>
    u.identity.startsWith("function:public.gauge_save(")
  )
  expect(units).toHaveLength(1)
  const save = units[0]!.sql
  expect(save.match(SAVE_FUNCTION)).toHaveLength(1)
  expect(save.slice(save.search(/\bAS\b/) + 2).trim().length).toBeGreaterThan(
    20
  )
  // Колонки таблиці й ТЧ довідника — набір, порядок і typmod
  const tables = JSON.stringify(
    model.physical.tables.filter(
      (t) => t.name === "gauge" || t.name === "gauge_lines"
    )
  )
  return { save, tables }
}

let base: Rendered
beforeAll(async () => {
  base = await render(() => {})
})

describe("<t>_save і набір колонок довідника", () => {
  it("база: рівно одна gauge_save з тілом, DDL таблиці знайдено", () => {
    expect(base.save.length).toBeGreaterThan(0)
    expect(base.tables).toContain("counter")
  })

  const changing: [string, Edit][] = [
    [
      "зняття реквізиту",
      (g) => {
        g.attributes = attributes(g).filter((a) => a.name !== "counter")
      },
    ],
    [
      "зняття й додавання реквізиту з новим id",
      (g) => {
        const counter = attributeNamed(g, "counter")
        g.attributes = [
          ...attributes(g).filter((a) => a !== counter),
          { ...counter, id: uuid(990_001) },
        ]
      },
    ],
    [
      "перестановка реквізитів",
      (g) => {
        const [first, second, ...rest] = attributes(g)
        g.attributes = [second, first, ...rest]
      },
    ],
    [
      "зняття ТЧ",
      (g) => {
        g.tabularSections = []
      },
    ],
    [
      "зняття реквізиту ТЧ",
      (g) => {
        const lines = (g.tabularSections as Json[])[0]!
        lines.attributes = (lines.attributes as Json[]).filter(
          (a) => a.name !== "note"
        )
      },
    ],
    ["numbering: false", (g) => void (g.numbering = false)],
    [
      "hierarchyType FoldersAndItems",
      (g) => void (g.hierarchyType = "FoldersAndItems"),
    ],
    ["hierarchyType ItemsOnly", (g) => void (g.hierarchyType = "ItemsOnly")],
    ["owners", (g) => void (g.owners = [{ kind: "Catalog", name: "Project" }])],
    ["descriptionLength: 0", (g) => void (g.descriptionLength = 0)],
  ]

  it.each(changing)("%s змінює текст gauge_save", async (_name, edit) => {
    const v2 = await render(edit)
    expect(v2.tables).not.toBe(base.tables)
    expect(v2.save).not.toBe(base.save)
  })

  const stable: [string, Edit][] = [
    [
      "mainPresentation: Code — інша колонка пошуку",
      (g) => void (g.mainPresentation = "Code"),
    ],
    [
      "Numeric: precision і scale вгору",
      (g) => {
        Object.assign(attributeNamed(g, "amount"), { precision: 38, scale: 12 })
      },
    ],
    [
      "String: length вгору",
      (g) => {
        const lines = (g.tabularSections as Json[])[0]!
        const note = (lines.attributes as Json[]).find(
          (a) => a.name === "note"
        )!
        note.length = 80
      },
    ],
    ["descriptionLength 150 → 200", (g) => void (g.descriptionLength = 200)],
    [
      "required",
      (g) => {
        attributeNamed(g, "counter").required = true
      },
    ],
  ]

  it.each(stable)("%s лишає текст gauge_save тим самим", async (name, edit) => {
    const v2 = await render(edit)
    // Не порожній рядок: колонки справді змінилися (typmod, NOT NULL чи колонка
    // пошуку), інакше порівняння тексту було б порожнім
    expect(v2.tables).not.toBe(base.tables)
    expect(v2.save).toBe(base.save)
  })
})
