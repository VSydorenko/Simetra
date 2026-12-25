import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { tableRights } from "../contracts"
import { allowedActions } from "../rights/expand"
import {
  ORG_KIND_ID,
  adminRoles,
  compileRights,
  policyDomain,
  writeRoles,
} from "./fixtures/rights"
import {
  HOURS_REPORT_ID,
  PLATFORM_REPORT_ID,
  rightsReports,
} from "./fixtures/rights-report"

// Контракт прав без таблиці (спека звітів §6): звіт має мітку й скоуп, але
// рядків немає, тож база про нього нічого, крім прав, не знає.

const REPORT_IDS = [HOURS_REPORT_ID, PLATFORM_REPORT_ID]
const LABELS = /hours_report|platform_report|HoursReport|PlatformReport/

async function compiled(...layers: Parameters<typeof policyDomain>) {
  const { model, diagnostics } = await compileRights(
    policyDomain(adminRoles(), writeRoles(), ...layers)
  )
  expect(diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return model!
}

describe("rights contract of a report", () => {
  let model: CompiledModel
  let without: CompiledModel
  beforeAll(async () => {
    model = await compiled(rightsReports())
    without = await compiled()
  })

  it("has the label and the scope, and no table or carriers", () => {
    const found = model.contracts.rights.filter((c) =>
      REPORT_IDS.includes(c.objectId)
    )
    expect(found.map((c) => [c.kindLabel, c.scopeKindId])).toEqual([
      ["hours_report", ORG_KIND_ID],
      ["platform_report", undefined],
    ])
    for (const contract of found) {
      expect(contract).not.toHaveProperty("table")
      expect(contract).toMatchObject({
        transitions: [],
        ownership: [],
        access: [],
      })
    }
  })

  it("is out of the contracts with a table, and nothing else is", () => {
    expect(tableRights(model.contracts.rights)).toEqual(
      without.contracts.rights
    )
  })

  it("gives no policies, triggers, signals or other SQL objects", () => {
    // Стан досягнуто: домен має політики й тригери, а сигнали ввімкнено.
    const identities = (m: CompiledModel) => m.sqlUnits.map((u) => u.identity)
    const objects = model.sqlUnits.filter((u) =>
      /^CREATE (POLICY|TRIGGER)/.test(u.sql)
    )
    expect(objects.length).toBeGreaterThan(50)
    expect(identities(model)).toEqual(identities(without))
    expect(objects.filter((u) => LABELS.test(u.sql))).toEqual([])
    expect(
      model.sqlUnits.filter((u) => REPORT_IDS.includes(u.ownerObjectId ?? ""))
    ).toEqual([])
    expect(model.physical).toEqual(without.physical)
    expect(model.contracts.access).toEqual(without.contracts.access)
  })

  it("gives a scope role no read on an unscoped report", () => {
    // На нескоупленому об'єкті рівень скоупу має лише `read`, якого у звіту
    // немає; документ того самого рівня доводить, що правило діє.
    const allowed = (kindLabel: string) => [
      ...allowedActions(
        { level: "scope", scopeKindId: ORG_KIND_ID },
        model.contracts.rights.find((c) => c.kindLabel === kindLabel)!,
        true
      )!,
    ]
    expect(allowed("announcement")).toEqual(["read"])
    expect(allowed("platform_report")).toEqual([])
  })
})
