import { describe, expect, it } from "vitest"
import { PROVIDER_SCHEMAS } from "simetra/model"
import {
  PROVIDER_BASE_EXTENSIONS,
  PROVIDER_INSTALLABLE_EXTENSIONS,
  PROVIDER_PUBLIC_SCHEMA_GRANTS,
  PROVIDER_SHADOW_TEMPLATES,
  PROVIDER_SURFACES,
  PROVIDER_UNMANAGED_EXTENSIONS,
  renderProviderSeed,
} from "../engine/provider/presets"
import { UNMANAGED_SCHEMAS } from "../render/desired-state"

/**
 * Пресет провайдера узгоджений із рендером бажаного стану. Рівність пресету
 * політиці закріпленого двигуна тримає контрактний тест адаптера в
 * @simetrajs/designer (`schema-engine/__tests__/engine-policy.test.ts`).
 */
describe("provider preset matches the desired-state render", () => {
  it("schemas the render does not create are provider schemas", () => {
    // `public` існує в кожній базі Postgres — не схема провайдера
    expect([...UNMANAGED_SCHEMAS].sort()).toEqual(
      ["public", ...PROVIDER_SCHEMAS].sort()
    )
  })
})

describe("postgres preset of T2", () => {
  it("unmanaged extensions, base state and seed", () => {
    expect(PROVIDER_UNMANAGED_EXTENSIONS).toEqual(["plpgsql", "plpgsql_check"])
    expect(PROVIDER_PUBLIC_SCHEMA_GRANTS).toEqual([
      { grantee: "PUBLIC", privileges: ["USAGE"] },
    ])
    expect(PROVIDER_BASE_EXTENSIONS).toEqual([])
    // Тінь копіюється з шаблону, що базовий стан уже несе
    expect(renderProviderSeed()).toBe("")
  })

  it("surface is the Better Auth user table, triggers only", () => {
    expect(PROVIDER_SURFACES).toEqual([
      {
        schema: "better_auth",
        table: "user",
        classes: ["trigger", "references"],
      },
    ])
  })

  it("has no installable extensions", () => {
    expect(PROVIDER_INSTALLABLE_EXTENSIONS).toEqual([])
  })

  it("shadow template is simetra_template", () => {
    expect(PROVIDER_SHADOW_TEMPLATES).toBe("simetra_template")
  })
})
