import { beforeAll, describe, expect, it } from "vitest"
import {
  authorColumns,
  keyColumn,
  serviceDateColumns,
  versionColumn,
} from "simetra/model"
import { compile, platformInstall, type CompiledModel } from "simetra/compiler"
import {
  GENERATOR_FATE,
  PLATFORM_FAMILY_FATE,
  adoptionFateResolver,
  type FateUnit,
} from "../adoption-fate"
import {
  adminRoles,
  commandCoreLayer,
  compileRights,
  INVITATIONS,
  languagesLayer,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import { registersK4 } from "./fixtures/registers-k4"
import { expectClean } from "./helpers"

// Незалежний бік оракула — ручний літерал (рішення гейта проби, п. 2–3)
const PLATFORM_GENERATORS = ["signalOutbox"]

describe("adoption fate record", () => {
  it("every generator is kindBound except signalOutbox, mechanics goes by family", () => {
    for (const [generator, fate] of Object.entries(GENERATOR_FATE)) {
      const expected =
        generator === "mechanics"
          ? "byTriggerFamily"
          : PLATFORM_GENERATORS.includes(generator)
            ? "platform"
            : "kindBound"
      expect(fate, generator).toBe(expected)
    }
    expect(GENERATOR_FATE.functionExecute).toBe("kindBound")
    expect(GENERATOR_FATE.schemaUsage).toBe("kindBound")
  })

  it("every trigger family is kindBound", () => {
    for (const [family, entry] of Object.entries(PLATFORM_FAMILY_FATE))
      expect(entry.fate, family).toBe("kindBound")
  })

  it("carries the layer reference form of mechanics, author, key and numbering", () => {
    // Ті самі колонки, що тримає `LAYER_COLUMNS` зворотної генерації, поки
    // задача 3 її не видалить
    const layerColumns = {
      mechanics: [
        ...serviceDateColumns().filter((c) => c.logicalName === "updatedAt"),
        versionColumn(),
      ].map((c) => c.physicalName),
      author: authorColumns().map((c) => c.physicalName),
      key: [keyColumn(false).physicalName],
    }
    for (const [family, columns] of Object.entries(layerColumns))
      expect(
        PLATFORM_FAMILY_FATE[family as keyof typeof layerColumns].layer,
        family
      ).toEqual({ form: "columns", columns })
    expect(PLATFORM_FAMILY_FATE.mechanics.layer).toEqual({
      form: "columns",
      columns: ["updated_at", "version"],
    })
    expect(PLATFORM_FAMILY_FATE.numbering.layer).toEqual({
      form: "triggerArguments",
    })
    const withLayer = Object.entries(PLATFORM_FAMILY_FATE)
      .filter(([, e]) => e.layer !== undefined)
      .map(([f]) => f)
      .sort()
    expect(withLayer).toEqual(["author", "key", "mechanics", "numbering"])
  })
})

describe("adoption fate of compiled units", () => {
  let model: CompiledModel
  let resolve: ReturnType<typeof adoptionFateResolver>
  let generated: FateUnit[]

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(
        writeRoles(),
        adminRoles(),
        commandCoreLayer(),
        languagesLayer(),
        INVITATIONS
      )
    )
    expectClean(result)
    model = result.model!
    const install = await platformInstall("postgres")
    resolve = adoptionFateResolver({
      installIdentities: new Set(install.units.map((u) => u.identity)),
      tables: model.physical.tables,
    })
    generated = model.sqlUnits.filter(
      (u): u is typeof u & { generator: NonNullable<typeof u.generator> } =>
        u.file === undefined && u.generator !== undefined
    )
  })

  const fateOf = (identity: string) => {
    const unit = generated.find((u) => u.identity === identity)
    expect(unit, identity).toBeDefined()
    return resolve(unit!)
  }

  it("install units are platform", async () => {
    const install = await platformInstall("postgres")
    expect(install.units.length).toBeGreaterThan(0)
    for (const unit of install.units)
      expect(resolve(unit as FateUnit), unit.identity).toBe("platform")
  })

  it("shared trigger functions and their grants are platform", () => {
    for (const identity of [
      "function:simetra.touch()",
      "function:simetra.author()",
      "function:simetra.key_immutable()",
      "function:simetra.number_counter_reseed(uuid,uuid)",
      "grant:revoke:function:simetra.touch():public:execute",
      "grant:revoke:function:simetra.number_counter_reseed(uuid,uuid):public:execute",
      "sequence:simetra.row_version",
      "grant:revoke:sequence:simetra.row_version:public:all",
    ])
      expect(fateOf(identity), identity).toBe("platform")
  })

  it("hierarchy and language-state units are kindBound", () => {
    for (const identity of [
      "function:public.ticket_simetra_hierarchy()",
      "grant:revoke:function:public.ticket_simetra_hierarchy():public:execute",
      "function:public.languages_simetra_language()",
    ])
      expect(fateOf(identity), identity).toBe("kindBound")
    const hierarchy = generated.filter(
      (u) => u.class === "trigger" && u.identity.includes("simetra_hierarchy")
    )
    expect(hierarchy.length).toBeGreaterThan(0)
    for (const unit of hierarchy)
      expect(resolve(unit), unit.identity).toBe("kindBound")
  })

  it("mechanics triggers are kindBound", () => {
    const triggers = generated.filter(
      (u) => u.class === "trigger" && u.generator === "mechanics"
    )
    expect(triggers.length).toBeGreaterThan(0)
    for (const unit of triggers)
      expect(resolve(unit), unit.identity).toBe("kindBound")
  })

  it("resolves every generated unit of rights and registers models", async () => {
    const registers = await compile(registersK4())
    expectClean(registers, { allow: ["rights.scope-kind-unread"] })
    for (const compiled of [model, registers.model!]) {
      const resolver = adoptionFateResolver({
        installIdentities: new Set(),
        tables: compiled.physical.tables,
      })
      for (const unit of compiled.sqlUnits)
        if (unit.file === undefined && unit.generator !== undefined)
          expect(["platform", "kindBound"], unit.identity).toContain(
            resolver({ ...unit, generator: unit.generator })
          )
    }
  })

  it("a mechanics unit without a registry family is an internal error", () => {
    expect(() =>
      resolve({
        class: "function",
        identity: "function:public.unknown()",
        generator: "mechanics",
      })
    ).toThrow(/no trigger family/)
  })
})
