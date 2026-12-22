import { describe, expect, it } from "vitest"
import {
  applyChanges,
  compile,
  promoteObject,
  type PromoteInput,
} from "simetra/compiler"
import { adoptedSourcesDomain, regimeArcs } from "./fixtures/rights"
import { uuid } from "./helpers"

/**
 * Зміна режиму (#722): прийняте джерело, яке судиться при читанні, стає
 * каталогом прав над тими самими рядками, який судить правило запису.
 * Промоцію план приймає лише із записом, чия `base` — хеш застосованої моделі
 * (`plan.promotion-base`, `promotion-transition.test.ts`), тож запис дає лише
 * `promote` над моделлю, яку застосовано. Одна зміна моделі недосяжна; двома
 * застосуваннями (спершу без джерела) — досяжна, тож промоцію в каталог прав
 * `promote` відмовляє (`docs/architecture/rights-administration.md`
 * «Розгортання: перевірки плану»), а в звичайний довідник пропускає.
 */

function promote(files: ReadonlyMap<string, string>, mapping: PromoteInput) {
  let n = 950_000
  return promoteObject(files, mapping, {
    schemaPath: (file, schemaFile) => `schemas-of/${file}/${schemaFile}`,
    newId: () => uuid(++n),
  })
}

async function cleanHash(files: ReadonlyMap<string, string>) {
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!.hash
}

// Компіляції проєкту прав і промоція — довше за типовий тайм-аут.
const TIMEOUT = 30_000

const errors = (result: Awaited<ReturnType<typeof promote>>) =>
  result.diagnostics
    .filter((d) => d.severity === "error")
    .map((d) => [d.code, d.pointer])

describe.each(regimeArcs())(
  "regime change of the $arc source",
  ({ intermediate, mapping, sourceRefusal, table }) => {
    it(
      "is refused in one model change: promote over the model with the source writes nothing",
      async () => {
        const files = adoptedSourcesDomain()
        await cleanHash(files)
        // Звичайний довідник: одну зміну відсікає саме джерело, а не відмова
        // каталогу прав, яку стверджує наступний тест.
        const result = await promote(files, mapping(false))
        expect(result.ok).toBe(false)
        expect(result.record).toBeUndefined()
        expect(errors(result)).toContainEqual(sourceRefusal)
      },
      TIMEOUT
    )

    it(
      "is refused in two applies: promote into the rights catalog after the source is dropped",
      async () => {
        const files = intermediate()
        await cleanHash(files)
        const result = await promote(files, mapping(true))
        expect(result.ok).toBe(false)
        expect(result.record).toBeUndefined()
        expect(errors(result)).toEqual([["promote.unit-unsupported", ""]])
        expect(result.diagnostics[0]!.params).toMatchObject({
          detail: expect.stringContaining(
            "membership or role-assignments catalog"
          ),
        })
      },
      TIMEOUT
    )

    it(
      "control: the same table promotes into a plain catalog after the source is dropped",
      async () => {
        const applied = await cleanHash(adoptedSourcesDomain())
        const files = intermediate()
        const base = await cleanHash(files)
        const result = await promote(files, mapping(false))
        expect(errors(result)).toEqual([])
        expect(result.ok).toBe(true)
        // Запис прив'язано до проміжної моделі: другим застосуванням, після
        // того як застосовано модель без джерела.
        expect(result.record!.base).toBe(base)
        expect(result.record!.base).not.toBe(applied)
        expect(result.record!.tables.map((t) => t.from)).toEqual([table])
        await cleanHash(applyChanges(files, result.changes))
      },
      TIMEOUT
    )
  }
)
