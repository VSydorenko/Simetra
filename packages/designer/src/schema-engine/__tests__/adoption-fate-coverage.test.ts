import { describe, expect, it } from "vitest"
import {
  GENERATOR_FATE,
  PLATFORM_FAMILY_FATE,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import { isObjectTable } from "simetra/model"
import { FIXTURES } from "../../../../simetra/test/support"
import {
  DOCS_GRANT,
  POLICY_DEBT,
  POLICY_FUNCTION,
  READ_POLICY,
  policyFiles,
} from "../../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import {
  SIMETRA_FOLDERS,
  fateMembers,
  kindlessInvokerFolder,
  rightsStorageFolder,
  withCallGuard,
} from "../../__tests__/support/adoption-fixtures"
import {
  PLATFORM_FAMILIES,
  PLATFORM_GENERATORS,
} from "./fixtures/adoption-fate-literal"

/**
 * Повнота корпусу прийому на рівні компіляції (И-ДП-6, доповнення до тесту
 * повноти DB-прогону в `round-trip.db.test.ts`): фікстури корпусу самі по
 * собі несуть кожен член запису долі, тож нова фікстура чи генератор без
 * фікстури червоніє тут ще до бази. Спостереження доводить лише DB-прогін.
 */

async function compiled(files: Map<string, string>): Promise<CompiledModel> {
  const result = await compile(files)
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

describe("the adoption corpus carries every member of the fate record", () => {
  it("kindBound members occur in a fixture with kinds, platform members in the fixture without kinds", async () => {
    const withKinds = [
      ...FIXTURES.map(([, fixture]) => fixture("postgres")),
      ...SIMETRA_FOLDERS.map(([, fixture]) => fixture()),
    ]
    const kindBound = new Set<string>()
    for (const files of withKinds)
      for (const member of fateMembers(await compiled(files)))
        kindBound.add(member)
    const platform = fateMembers(await compiled(await kindlessInvokerFolder()))
    const missing = [
      ...Object.keys(GENERATOR_FATE).map((g) => ({
        member: `generator:${g}`,
        isPlatform: PLATFORM_GENERATORS.includes(g),
      })),
      ...Object.keys(PLATFORM_FAMILY_FATE).map((f) => ({
        member: `family:${f}`,
        isPlatform: PLATFORM_FAMILIES.includes(f),
      })),
    ]
      .filter(({ member, isPlatform }) =>
        isPlatform ? !platform.has(member) : !kindBound.has(member)
      )
      .map(({ member }) => member)
    expect(missing).toEqual([])
  })

  it("the rights fixture carries the document command kernels", async () => {
    // Ядра документа К2 (`<документ>_save`, `_mark_deletion`) — генератор
    // `catalogCommand`; без документа в фікстурі їх не спостерігала б відмова
    const model = await compiled(withCallGuard(rightsStorageFolder()))
    const documents = new Set(
      model.objects.filter((o) => o.kind === "Document").map((o) => o.id)
    )
    const mains = model.physical.tables
      .filter(isObjectTable)
      .filter(
        (t) =>
          documents.has(t.origin.objectId) &&
          t.origin.tabularSectionId === undefined &&
          t.origin.part === undefined
      )
      .map((t) => t.name)
    const kernels = model.sqlUnits
      .filter((u) => u.generator === "catalogCommand" && u.class === "function")
      .map((u) => u.name)
    const documentKernels = mains.flatMap((table) =>
      [`${table}_save`, `${table}_mark_deletion`].filter((name) =>
        kernels.includes(name)
      )
    )
    expect(mains.length).toBeGreaterThan(0)
    expect(documentKernels).toEqual(
      mains.flatMap((table) => [`${table}_save`, `${table}_mark_deletion`])
    )
  })

  it("the policy function fixture names no scope set or dimension function", async () => {
    // Вона йде ланцюжком §9 чужої бази без мутацій ремонту, а він вимагає
    // ланцюжка для таких функцій (`Loss.definers`)
    const { project } = await compiled(
      policyFiles(
        POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT(),
        POLICY_DEBT()
      )
    )
    expect(project.scopeKinds).toEqual([])
    expect(project.accessDimensions).toEqual([])
  })
})
