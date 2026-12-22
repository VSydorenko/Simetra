import { beforeAll, describe, expect, it } from "vitest"
import {
  buildClientCatalog,
  buildRuntimeCatalog,
  type CompiledModel,
} from "simetra/compiler"
import {
  clientCatalogSchema,
  runtimeCatalogSchema,
  type RuntimeCatalog,
} from "simetra/model"
import { INVITATIONS, compileRights, withRoles } from "./fixtures/rights"

// Каталог рантайму з запрошеннями (спека запрошень §8): прапорець, видача й
// видалення — лише на довіднику членства виду із запрошеннями; ядра решти
// записів не змінюються, тож `kernelHash` їхніх клієнтів лишається.

async function modelOf(...layers: Parameters<typeof withRoles>) {
  const result = await compileRights(withRoles(...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}

describe("runtime catalog of a project with invitations", () => {
  let onModel: CompiledModel
  let offModel: CompiledModel
  let on: RuntimeCatalog
  let off: RuntimeCatalog

  beforeAll(async () => {
    onModel = await modelOf(INVITATIONS)
    offModel = await modelOf()
    on = buildRuntimeCatalog(onModel)
    off = buildRuntimeCatalog(offModel)
  })

  const operationsOf = (catalog: RuntimeCatalog, name: string) =>
    catalog.objects.find((o) => o.name === name)?.operations

  it("sets the flag only with a kind that has invitations", () => {
    expect(on.invitations).toBe(true)
    expect(off).not.toHaveProperty("invitations")
    expect(runtimeCatalogSchema.safeParse(on).success).toBe(true)
  })

  it("gives issueInvitation to the membership catalog of the kind alone", () => {
    const holders = on.objects.filter(
      (o) => o.operations?.issueInvitation !== undefined
    )
    expect(holders.map((o) => o.name)).toEqual(["OrgMember"])
    const [member] = holders
    expect(member!.membership).toBeDefined()
    // Ядро видачі й контекст `update` того ж довідника: T3 ставить контекст
    // за каталогом, а не за входом.
    expect(member!.operations!.issueInvitation).toEqual({
      function: { schema: "public", name: "org_member_invitation_issue" },
      context: member!.operations!.update!.context,
    })
    expect(
      off.objects.filter((o) => o.operations?.issueInvitation !== undefined)
    ).toEqual([])
  })

  it("opens delete on the membership catalog and nowhere else", () => {
    const deletable = (catalog: RuntimeCatalog) =>
      new Set(
        catalog.objects
          .filter((o) => o.operations?.delete !== undefined)
          .map((o) => o.name)
      )
    const gained = [...deletable(on)].filter((n) => !deletable(off).has(n))
    expect(gained).toEqual(["OrgMember"])
    expect([...deletable(off)].every((n) => deletable(on).has(n))).toBe(true)
  })

  it("leaves the kernelHash of every other entry unchanged", () => {
    const hashes = (catalog: RuntimeCatalog) =>
      new Map(catalog.objects.map((o) => [o.name, o.kernelHash]))
    const before = hashes(off)
    const after = hashes(on)
    const changed = [...after]
      .filter(([name, hash]) => before.get(name) !== hash)
      .map(([name]) => name)
    expect(changed).toEqual(["OrgMember"])
    expect(operationsOf(on, "OrgMember")?.issueInvitation).toBeDefined()
  })

  it("carries the flag to the client catalog, without the operations", () => {
    const client = buildClientCatalog(on, onModel)
    expect(client.invitations).toBe(true)
    expect(clientCatalogSchema.safeParse(client).success).toBe(true)
    expect(JSON.stringify(client)).not.toContain("invitation_issue")
    expect(buildClientCatalog(off, offModel)).not.toHaveProperty("invitations")
  })
})
