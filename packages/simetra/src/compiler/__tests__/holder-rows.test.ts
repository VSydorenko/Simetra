import { beforeAll, describe, expect, it } from "vitest"
import {
  holderRows,
  type CompiledModel,
  type HolderPolicy,
  type HolderSlice,
} from "simetra/compiler"
import { ORG_KIND_ID, compileRights, policyDomain } from "./fixtures/rights"
import { loadShapeParsers, tree } from "./fixtures/sql-shape"
import { expectClean } from "./helpers"

// Політика видів носіїв (`docs/architecture/rights-administration.md` «Носії»;
// І7 ПМ1b): `all` рахує носіїв усіх видів, `nonService` — без службових
// (`machine`, `system`), `keyIssuer` — без `machine`, а `system` лишається
// (спека ключів §5.3); зріз `fullAccess` і `container` — над тими самими
// рядками.

let domain: CompiledModel
beforeAll(async () => {
  await loadShapeParsers()
  const result = await compileRights(policyDomain())
  expectClean(result)
  domain = result.model!
})

const ORG = `'${ORG_KIND_ID}'::uuid`

const direct = (container: boolean) =>
  `SELECT a.org_id AS scope, m.user_id AS actor, a.archetype AS archetype${container ? ", a.container AS container" : ""} FROM public.org_role_assignments a JOIN public.org_member m ON m.id = a.subject AND m.org_id = a.org_id JOIN public.users u ON u.id = m.user_id AND NOT u.invalid WHERE a.custom_role IS NULL AND NOT a.deletion_mark AND m.user_id IS NOT NULL`
const nonService = (container: boolean) =>
  `SELECT h.scope, h.actor, h.archetype${container ? ", h.container" : ""} FROM (${direct(container)}) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind IN ('machine', 'system'))`
const keyIssuer = (container: boolean) =>
  `SELECT h.scope, h.actor, h.archetype${container ? ", h.container" : ""} FROM (${direct(container)}) h WHERE NOT EXISTS (SELECT 1 FROM public.users su WHERE su.id = h.actor AND su.user_kind = 'machine')`
const fullAccess = (rows: string) =>
  `SELECT h.scope, h.actor FROM (${rows}) h JOIN simetra.rights_full_access_roles() f ON f.role_id = h.archetype AND f.storage_id IS NOT DISTINCT FROM ${ORG}`

describe("holderRows", () => {
  it.each<[HolderPolicy, HolderSlice, string]>([
    ["all", {}, direct(false)],
    ["all", { container: true }, direct(true)],
    ["all", { fullAccess: true }, fullAccess(direct(false))],
    ["nonService", {}, nonService(false)],
    ["nonService", { container: true }, nonService(true)],
    ["nonService", { fullAccess: true }, fullAccess(nonService(false))],
    ["keyIssuer", {}, keyIssuer(false)],
    ["keyIssuer", { fullAccess: true }, fullAccess(keyIssuer(false))],
  ])("policy %s, slice %o", (policy, slice, expected) => {
    const org = domain.contracts.rightsCatalogs.find(
      (catalog) => catalog.level.level === "scope"
    )!
    expect(
      tree(
        holderRows(
          policy,
          slice,
          org,
          domain.contracts,
          domain.physical,
          domain.project.naming.attributeCase
        )
      )
    ).toEqual(tree(expected))
  })
})
