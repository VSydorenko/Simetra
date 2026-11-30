import { describe, expect, it } from "vitest"
import { rightsDomainRows, type CompiledModel } from "simetra/compiler"
import { expandedProjection } from "../rights/functions"
import {
  ORG_ADMIN_ID,
  ORG_MEMBER_ROLE_ID,
  ROLE_FILE,
  SET_FILE,
  compileRights,
  deny,
  grant,
  grantAll,
  objects,
  withRoles,
  type Layer,
} from "./fixtures/rights"

const ACCEPT = "acceptInvitation"

async function compiled(...layers: Layer[]): Promise<CompiledModel> {
  const result = await compileRights(withRoles(...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

const orgMember = (model: CompiledModel) =>
  model.contracts.rights.find(
    (c) => c.objectId === model.objects.find((o) => o.name === "OrgMember")!.id
  )!

// Р-З1-2: дія реєстру довідника членства з ознакою «платформна»; ефект —
// лише колонка користувача, яку контракт резолвить з `membership.user`.
describe("platform action acceptInvitation", () => {
  // Компіляція з довідником членства не падає: шапку дії резолвить контракт
  // з реквізиту застосунку, а не з реєстру стандартних колонок.
  it("is the last action of a membership catalog, its header the user column", async () => {
    const model = await compiled()
    const contract = orgMember(model)
    expect(contract.actions.map((a) => a.action)).toEqual([
      "read",
      "create",
      "update",
      "markDeletion",
      "delete",
      ACCEPT,
    ])
    expect(contract.actions.at(-1)).toEqual({
      action: ACCEPT,
      name: ACCEPT,
      requires: ["read"],
      effects: { dml: ["update"], header: ["user_id"], tabularSections: false },
      natural: [],
      platform: true,
      extents: contract.actions[0]!.extents,
    })
    // Інший довідник платформної дії не має.
    const project = model.contracts.rights.find(
      (c) => c.kindLabel === "project"
    )!
    expect(project.actions.map((a) => a.action)).not.toContain(ACCEPT)
  })

  it("is given by neither grantAll, fullAccess nor the delta domain", async () => {
    const model = await compiled({
      [ROLE_FILE("OrgMember")]: { grants: [grantAll("any")] },
    })
    const memberId = orgMember(model).objectId
    const onMember = (rows: { objectId: string; action: string }[]) =>
      rows.filter((row) => row.objectId === memberId).map((row) => row.action)
    // Оракул живий: розгортання дає інші дії довідника членства.
    expect(
      onMember(
        model.contracts.rightsProjection.filter(
          (row) => row.roleId === ORG_MEMBER_ROLE_ID
        )
      )
    ).toContain("update")
    expect(
      onMember(
        model.contracts.rightsProjection.filter(
          (row) => row.roleId === ORG_MEMBER_ROLE_ID
        )
      )
    ).not.toContain(ACCEPT)
    const full = onMember(
      expandedProjection(model.contracts).filter(
        (row) => row.roleId === ORG_ADMIN_ID
      )
    )
    expect(full).toContain("delete")
    expect(full).not.toContain(ACCEPT)
    const delta = rightsDomainRows(model.contracts).filter(
      (row) => row.object === orgMember(model).kindLabel
    )
    expect(delta.map((row) => row.action)).toContain("update")
    expect(delta.map((row) => row.action)).not.toContain(ACCEPT)
  })
})

describe("rights.platform-action", () => {
  const member = (entry: unknown): Layer => ({
    [ROLE_FILE("OrgMember")]: { grants: [entry] },
  })
  it.each([
    [
      "a grant",
      member(grant(objects(["Catalog", "OrgMember"]), ["read", ACCEPT], "any")),
      ROLE_FILE("OrgMember"),
      "/grants/0/grant/actions/1",
    ],
    [
      "a deny",
      member(deny(objects(["Catalog", "OrgMember"]), [ACCEPT])),
      ROLE_FILE("OrgMember"),
      "/grants/0/deny/actions/0",
    ],
    [
      "a grant on an object without the action",
      member(grant(objects(["Catalog", "Project"]), [ACCEPT], "any")),
      ROLE_FILE("OrgMember"),
      "/grants/0/grant/actions/0",
    ],
    [
      "a withAction selector",
      member(grant({ withAction: ACCEPT }, ["read"], "any")),
      ROLE_FILE("OrgMember"),
      "/grants/0/grant/objects/withAction",
    ],
    [
      "an action under a withAction selector",
      member(grant({ withAction: "update" }, [ACCEPT], "any")),
      ROLE_FILE("OrgMember"),
      "/grants/0/grant/actions/0",
    ],
    [
      "a set grant",
      {
        [SET_FILE("TaskReaders")]: {
          grants: [grant(objects(["Catalog", "OrgMember"]), [ACCEPT], "any")],
        },
      },
      SET_FILE("TaskReaders"),
      "/grants/0/grant/actions/0",
    ],
  ])("refuses %s naming it", async (_name, layer, file, pointer) => {
    const result = await compileRights(withRoles(layer))
    expect(
      result.diagnostics
        .filter((d) => d.severity === "error")
        .map(({ code, file, pointer, params }) => ({
          code,
          file,
          pointer,
          params,
        }))
    ).toEqual([
      {
        code: "rights.platform-action",
        file,
        pointer,
        params: { action: ACCEPT },
      },
    ])
  })
})
