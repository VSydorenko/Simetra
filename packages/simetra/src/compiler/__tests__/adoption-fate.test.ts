import { describe, expect, it } from "vitest"
import {
  authorColumns,
  keyColumn,
  serviceDateColumns,
  versionColumn,
} from "simetra/model"
import { GENERATOR_FATE, PLATFORM_FAMILY_FATE } from "../adoption-fate"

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
    // Незмінність проведеного — обмеження таблиць виду, не частина установки
    expect(GENERATOR_FATE.posting).toBe("kindBound")
  })

  it("every trigger family is kindBound", () => {
    for (const [family, entry] of Object.entries(PLATFORM_FAMILY_FATE))
      expect(entry.fate, family).toBe("kindBound")
    expect(PLATFORM_FAMILY_FATE.posted).toEqual({ fate: "kindBound" })
  })

  it("carries the layer reference form of mechanics, author, key and numbering", () => {
    // Еталон шару, який шлях 1 (чужа база без теки) звіряє з колонками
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
