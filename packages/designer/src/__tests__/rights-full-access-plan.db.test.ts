import pg from "pg"
import { expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import {
  ROLE_FILE,
  policyDomain,
  profileLayer,
  type Layer,
} from "../../../simetra/test/support"
import {
  ORG_ADMIN_ID,
  TAG_ID,
  promotableTag,
  promotedRights,
  tagMapping,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  applyPlanned,
  planOn,
  query,
  seedRuntimeActor,
  withModelTarget,
} from "./support/db"

/**
 * Зміна коду, що лишає тенант без носія `fullAccess`
 * (`docs/architecture/rights-administration.md` «Розгортання: перевірки плану»).
 * База потрібна: носіїв план читає з даних цілі, а дозвіл судить `apply` над
 * справжнім артефактом.
 */
const modelOf = async (...layers: Layer[]): Promise<CompiledModel> => {
  const result = await compile(policyDomain(profileLayer(), ...layers))
  expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
  return result.model!
}
const orgAdmin = (fullAccess: boolean): Layer => ({
  [ROLE_FILE("OrgAdmin")]: { fullAccess },
})

const appliedHash = async (url: string) =>
  (await query<{ v: string }>(url, "SELECT simetra.applied_snapshot_hash() v"))
    .map((row) => row.v)
    .at(0)

it("the loss of the last fullAccess holder needs the access: item of this plan", async () => {
  const [old, next] = [await modelOf(), await modelOf(orgAdmin(false))]
  await withModelTarget(old, async (url) => {
    const owner = new pg.Client({ connectionString: url })
    await owner.connect()
    const tenants: string[] = []
    const addTenant = async () => {
      const { org } = await seedRuntimeActor(owner, [ORG_ADMIN_ID])
      tenants.push(org)
    }
    const planned = async () => {
      const outcome = await planOn(url, next)
      if (outcome.status !== "planned")
        throw new Error(JSON.stringify(outcome.diagnostics))
      return outcome.artifact
    }
    const lossOf = (artifact: Awaited<ReturnType<typeof planned>>) =>
      artifact.permissionItems.filter((item) =>
        item.token.startsWith("access:fullAccess:")
      )
    try {
      await addTenant()
      const [earlier] = lossOf(await planned())
      await addTenant()
      const artifact = await planned()
      const [item, ...rest] = lossOf(artifact)
      expect(rest).toEqual([])
      expect(item!.summary).toHaveLength(2)
      for (const org of tenants) expect(item!.summary.join("\n")).toContain(org)
      expect(artifact.requiredPermissions).toContain(item!.token)

      const others = artifact.requiredPermissions.filter(
        (token) => token !== item!.token
      )
      const before = await appliedHash(url)
      const without = await applyPlanned(url, next, artifact, others)
      expect(without.status).not.toBe("committed")
      expect(without.diagnostics.map((d) => d.code)).toEqual([
        "apply.permission-required",
      ])
      expect(without.diagnostics[0]!.message).toContain(tenants[0])
      // Токен плану, що бачив одного тенанта, цього плану не дозволяє.
      const stale = await applyPlanned(url, next, artifact, [
        ...others,
        earlier!.token,
      ])
      expect(stale.diagnostics.map((d) => d.code).sort()).toEqual([
        "apply.permission-required",
        "apply.permission-unknown",
      ])
      expect(await appliedHash(url)).toBe(before)

      const applied = await applyPlanned(url, next, artifact, [
        ...others,
        item!.token,
      ])
      expect(applied.status, JSON.stringify(applied.diagnostics)).toBe(
        "committed"
      )
      expect(await appliedHash(url)).toBe(next.hash)
    } finally {
      await owner.end()
    }
  })
})

it("a plan with a promotion carries the same item", async () => {
  const promoted = (fullAccess: boolean) =>
    promotedRights(promotableTag(), tagMapping(), (...layers) =>
      policyDomain(profileLayer(), orgAdmin(fullAccess), ...layers)
    )
  // Запис промоції прив'язано до моделі «до», а `fullAccess` знімає та сама зміна.
  const { before, record } = await promoted(true)
  const { desired } = await promoted(false)
  await withModelTarget(before, async (url) => {
    const owner = new pg.Client({ connectionString: url })
    await owner.connect()
    const { org } = await seedRuntimeActor(owner, [ORG_ADMIN_ID]).finally(() =>
      owner.end()
    )
    const outcome = await planOn(url, desired, [
      { record, file: `plans/${TAG_ID}.promotion.json` },
    ])
    if (outcome.status !== "planned")
      throw new Error(JSON.stringify(outcome.diagnostics))
    const { promotion, permissionItems, requiredPermissions } = outcome.artifact
    expect(promotion).not.toBeNull()
    const loss = permissionItems.filter((item) =>
      item.token.startsWith("access:fullAccess:")
    )
    expect(loss).toHaveLength(1)
    expect(loss[0]!.summary.join("\n")).toContain(org)
    expect(requiredPermissions).toContain(loss[0]!.token)
  })
})
