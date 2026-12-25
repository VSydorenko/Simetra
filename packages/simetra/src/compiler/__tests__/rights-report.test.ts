import { beforeAll, describe, expect, it } from "vitest"
import type { CompiledModel } from "simetra/compiler"
import { tableRights } from "../contracts"
import { allowedActions } from "../rights/expand"
import { expandedProjection } from "../rights/functions"
import {
  GLOBAL_ADMIN_ID,
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  ROLE_FILE,
  TASK_VIEWER_ID,
  adminRoles,
  compileRights,
  deny,
  grant,
  policyDomain,
  role,
  writeRoles,
} from "./fixtures/rights"
import {
  HOURS_REPORT,
  HOURS_REPORT_ID,
  PLATFORM_ALL_ID,
  PLATFORM_REPORT,
  PLATFORM_REPORT_ID,
  PLATFORM_USER_ID,
  REPORT_ALL_ID,
  REPORT_DENIED_ID,
  REPORT_READER_ID,
  REPORT_SELECTOR_ID,
  REPORT_USER_ID,
  reportRoles,
  rightsReports,
} from "./fixtures/rights-report"
import { uuid } from "./helpers"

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

  it("has one action, use, on the any extent and without requirements", () => {
    const found = model.contracts.rights.filter((c) =>
      REPORT_IDS.includes(c.objectId)
    )
    expect(found.map((c) => c.actions)).toEqual(
      REPORT_IDS.map(() => [
        {
          action: "use",
          name: "use",
          requires: [],
          effects: { dml: [], header: [], tabularSections: false },
          natural: [],
          extents: [{ form: "any" }],
        },
      ])
    )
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

// Кейс 14 спеки звітів §5.7: які гранти дають `use`, а які — ні.
describe("grants of use", () => {
  let model: CompiledModel
  beforeAll(async () => {
    model = await compiled(rightsReports(), reportRoles())
  })

  const rowsOf = (roleId: string) =>
    expandedProjection(model.contracts).filter((r) => r.roleId === roleId)
  const usesOf = (roleId: string) =>
    rowsOf(roleId)
      .filter((r) => REPORT_IDS.includes(r.objectId))
      .map((r) => [r.objectId, r.action, r.extent])
  const HOURS = [HOURS_REPORT_ID, "use", "any"]
  const PLATFORM = [PLATFORM_REPORT_ID, "use", "any"]

  it.each([
    ["an explicit grant", REPORT_USER_ID, [HOURS]],
    ["the selector withAction: use", REPORT_SELECTOR_ID, [HOURS]],
    ["grantAll of a scope role", REPORT_ALL_ID, [HOURS]],
    ["fullAccess of a scope role", ORG_ADMIN_ID, [HOURS]],
    ["an explicit grant of a global role", PLATFORM_USER_ID, [PLATFORM]],
    ["grantAll of a global role", PLATFORM_ALL_ID, [PLATFORM]],
    ["fullAccess of a global role", GLOBAL_ADMIN_ID, [PLATFORM]],
  ])("%s gives use of the reports of its level only", (_, roleId, expected) => {
    expect(usesOf(roleId)).toEqual(expected)
  })

  it.each([
    ["deny takes use out of grantAll", REPORT_DENIED_ID],
    ["the selector withAction: read skips a report", REPORT_READER_ID],
    ["a grant of read gives no use", TASK_VIEWER_ID],
  ])("%s", (_, roleId) => {
    // Роль діє: інших прав вона не втратила.
    expect(rowsOf(roleId).filter((r) => r.action === "read")).not.toEqual([])
    expect(usesOf(roleId)).toEqual([])
  })

  it("deny takes nothing but use out of grantAll", () => {
    const rights = (roleId: string) =>
      rowsOf(roleId).map((r) => [r.objectId, r.action, r.extent])
    expect(rights(REPORT_DENIED_ID)).toEqual(
      rights(REPORT_ALL_ID).filter(([objectId]) => objectId !== HOURS_REPORT_ID)
    )
  })
})

// Коди спеки звітів §6: рівень, обсяг і дія, яких звіт не має.
describe("refused grants on a report", () => {
  const org = { scopeKind: "org" }
  const level = (object: string, name: string) => ({
    code: "rights.grant-level",
    pointer: "/grants/0/grant/actions/0",
    params: { object, action: "use", level: name, role: "Probe" },
  })
  const extent = (name: string) => ({
    code: "rights.extent-unsupported",
    pointer: "/grants/0/grant/extent",
    params: { object: "HoursReport", extent: name },
  })
  it.each([
    [
      "a scope role on an unscoped report",
      org,
      grant(PLATFORM_REPORT, ["use"], "any"),
      level("PlatformReport", "scope"),
    ],
    [
      "a global role on a scoped report",
      "global",
      grant(HOURS_REPORT, ["use"], "any"),
      level("HoursReport", "global"),
    ],
    [
      "every user with the any extent",
      "everyUser",
      grant(PLATFORM_REPORT, ["use"], "any"),
      {
        code: "rights.grant-level",
        pointer: "/grants/0/grant/extent",
        params: { level: "everyUser", extent: "any", role: "Probe" },
      },
    ],
    ["the own extent", org, grant(HOURS_REPORT, ["use"], "own"), extent("own")],
    [
      "a dimension",
      org,
      grant(HOURS_REPORT, ["use"], { dimension: "region" }),
      extent("region"),
    ],
    [
      "read",
      org,
      grant(HOURS_REPORT, ["read"], "any"),
      {
        code: "rights.action-unknown",
        pointer: "/grants/0/grant/actions/0",
        params: { action: "read", object: "HoursReport" },
      },
    ],
    [
      "a denial of the own extent",
      org,
      deny(HOURS_REPORT, ["use"], "own"),
      { ...extent("own"), pointer: "/grants/0/deny/extent" },
    ],
  ])("%s", async (_, assignedOn, record, expected) => {
    const { model, diagnostics } = await compileRights(
      policyDomain(adminRoles(), writeRoles(), rightsReports(), {
        [ROLE_FILE("Probe")]: role(uuid(50_880), "Probe", assignedOn, {
          grants: [record],
        }),
      })
    )
    expect(model).toBeUndefined()
    expect(
      diagnostics
        .filter((d) => d.severity === "error")
        .map(({ code, file, pointer, params }) => ({
          code,
          file,
          pointer,
          params,
        }))
    ).toEqual([{ file: ROLE_FILE("Probe"), ...expected }])
  })
})
