import { describe, expect, it } from "vitest"
import {
  GENERATOR_FATE,
  PLATFORM_FAMILY_FATE,
  ROW_VERSION_SEQUENCE,
  SHARED_TRIGGER_FUNCTIONS,
} from "simetra/compiler"
import {
  BY_TRIGGER_FAMILY,
  LAYER_FAMILIES,
  PLATFORM_FAMILIES,
  PLATFORM_GENERATORS,
  SHARED_PLATFORM_OBJECTS,
} from "./fixtures/adoption-fate-literal"

/**
 * Запис долі прийому проти ручних літералів корпусу (спека П2 §9, «Доля прийому»):
 * літерал — бік оракула, незалежний від запису, тож зміна долі в записі
 * червоніє тут, а спостереження корпусу (`round-trip.db.test.ts`) звіряє з тим
 * самим літералом.
 */
describe("the adoption fate record equals the corpus literal", () => {
  it("every generator is kindBound except the literal's platform and by-family ones", () => {
    expect(GENERATOR_FATE).toEqual(
      Object.fromEntries(
        Object.keys(GENERATOR_FATE).map((generator) => [
          generator,
          BY_TRIGGER_FAMILY.includes(generator)
            ? "byTriggerFamily"
            : PLATFORM_GENERATORS.includes(generator)
              ? "platform"
              : "kindBound",
        ])
      )
    )
  })

  it("every trigger family has the literal's fate, and the layer reference only the literal's layer families", () => {
    expect(
      Object.fromEntries(
        Object.entries(PLATFORM_FAMILY_FATE).map(([family, entry]) => [
          family,
          { fate: entry.fate, layer: entry.layer !== undefined },
        ])
      )
    ).toEqual(
      Object.fromEntries(
        Object.keys(PLATFORM_FAMILY_FATE).map((family) => [
          family,
          {
            fate: PLATFORM_FAMILIES.includes(family) ? "platform" : "kindBound",
            layer: LAYER_FAMILIES.includes(family),
          },
        ])
      )
    )
  })

  it("every literal entry is a key of the record, so a stale entry goes red", () => {
    for (const g of [...PLATFORM_GENERATORS, ...BY_TRIGGER_FAMILY])
      expect(Object.keys(GENERATOR_FATE), g).toContain(g)
    for (const f of [...PLATFORM_FAMILIES, ...LAYER_FAMILIES])
      expect(Object.keys(PLATFORM_FAMILY_FATE), f).toContain(f)
  })

  it("the literal's shared platform objects are the compiler's shared objects", () => {
    // Перезасів нумерації — не тригерна функція: компілятор не експортує її
    // імені, тож вона лишається лише в літералі
    expect([...SHARED_PLATFORM_OBJECTS].sort()).toEqual(
      [
        "function:simetra.number_counter_reseed",
        ...SHARED_TRIGGER_FUNCTIONS.map(
          (f) => `function:${f.schema}.${f.name}`
        ),
        `sequence:${ROW_VERSION_SEQUENCE.schema}.${ROW_VERSION_SEQUENCE.name}`,
      ].sort()
    )
  })
})
