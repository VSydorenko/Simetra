import { describe, expect, it } from "vitest"
import { PROVIDER_LOGIN_ROLES } from "simetra/model"
import { ownerRefusal } from "../owner-gate"

describe("ownerRefusal", () => {
  it.each([
    [
      "no BYPASSRLS, not superuser",
      { role: "migrator", bypassrls: false, superuser: false },
    ],
    ["no row for the role (fail-closed)", undefined],
  ])("refuses: %s", (_name, row) => {
    expect(ownerRefusal(row)).toMatchObject({
      code: "plan.owner-not-bypassrls",
      severity: "error",
    })
  })

  it.each([
    ["BYPASSRLS", { role: "migrator", bypassrls: true, superuser: false }],
    ["superuser", { role: "migrator", bypassrls: false, superuser: true }],
  ])("passes: %s", (_name, row) => {
    expect(ownerRefusal(row)).toBeUndefined()
  })

  // Спільний вхід сервісів провайдера — відмова навіть з BYPASSRLS чи
  // суперкористувачем: власником об'єктів застосунку став би вхід сервісів
  it.each(PROVIDER_LOGIN_ROLES)("refuses the provider login %s", (role) => {
    expect(
      ownerRefusal({ role, bypassrls: true, superuser: true })
    ).toMatchObject({
      code: "plan.owner-provider-login",
      severity: "error",
      params: { role },
    })
  })
})
