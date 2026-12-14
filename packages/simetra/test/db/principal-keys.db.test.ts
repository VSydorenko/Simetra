import { createHash, randomBytes, randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PLATFORM_ROLES, PROVIDER_API_ROLES } from "simetra/model"
import {
  ORG_ADMIN_ID,
  ORG_KIND_ID,
  PROJECT_FILE,
  compileRights,
  policyDomain,
  tenantSelfService,
  type Layer,
} from "../../src/compiler/__tests__/fixtures/rights"
import { signUp } from "./auth"
import { claimsFor, commandAs, type Refusal } from "./connection"
import { testProvider } from "./profile"
import {
  assignmentRow,
  deploy,
  describeTransaction,
  insert,
  principalsLayer,
  profileLayer,
  serviceUser,
  type Seed,
} from "./rights-seed"

/**
 * Функції ключів принципала в базі (спека ключів §5.3, Р-ПМ2-9): прямий
 * виклик під роллю команд, як сирий SQL повз фазу T3. Відмову `act`
 * (І-ПМ2-10) судить сама функція `SECURITY DEFINER` — unit-рівень цього не
 * доводить. Кожен кейс спершу показує, що той самий викликач без `act`
 * проходить (носій `fullAccess` рівня для видачі, `administerRights` рівня
 * для відкликання й читання), інакше відмову дала б інша перевірка.
 */

const MEMBER = "org_member"
const ASSIGNMENTS = "org_role_assignments"

const PROJECT: Layer = {
  [PROJECT_FILE]: {
    ...profileLayer()[PROJECT_FILE],
    ...principalsLayer()[PROJECT_FILE],
  },
}

const noRight: Refusal = {
  code: "42501",
  message: "command.forbidden",
  detail: "no-right",
}

describe("principal key functions", () => {
  const tx = describeTransaction()
  const ids: Seed = {}

  beforeAll(async () => {
    const result = await compileRights(
      policyDomain(tenantSelfService(), PROJECT)
    )
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const client = await tx.open()
    await deploy(client, result.model!)
    ids.A = randomUUID()
    await insert(client, "organization", { id: ids.A })
    // Людина з `fullAccess` у A: носій рівня принципала й `administerRights`.
    ids.root = await signUp(client)
    ids.rootMember = randomUUID()
    await insert(client, MEMBER, {
      id: ids.rootMember,
      org_id: ids.A,
      user_id: ids.root,
    })
    await insert(client, ASSIGNMENTS, {
      org_id: ids.A,
      ...assignmentRow(ids.rootMember, { archetype: ORG_ADMIN_ID }),
    })
    ids.P = await serviceUser(client, "machine", {
      kind: ORG_KIND_ID,
      scope: ids.A,
      member: randomUUID(),
    })
    await client.query("SET CONSTRAINTS ALL IMMEDIATE")
    await client.query("SET CONSTRAINTS ALL DEFERRED")
  }, 120_000)
  afterAll(() => tx.close())

  const hash = () => createHash("sha256").update(randomBytes(32)).digest("hex")
  const human = () => claimsFor("user", ids.root!)
  const agent = () => ({ ...human(), act: { sub: randomUUID() } })

  // Таблицю ключів пишуть і читають лише функції платформи від власника
  // (спека ключів §5.3): жодна роль API й роль команд прав на неї не мають.
  it("grants no API role and not the command role any right on the keys table", async () => {
    const api = PROVIDER_API_ROLES[testProvider()]
    const roles = [api.user, api.anonymous, api.service, PLATFORM_ROLES.command]
      .filter((role): role is string => typeof role === "string")
      .sort()
    const { rows } = await tx
      .client()
      .query(
        "SELECT r.role, has_table_privilege(r.role, 'simetra.principal_keys', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS any FROM unnest($1::text[]) AS r(role) ORDER BY 1",
        [roles]
      )
    expect(rows).toEqual(roles.map((role) => ({ role, any: false })))
  })

  // І-ПМ2-10: сесія з `act` ключів не видає, не відкликає й не читає — і в
  // базі, а не лише у фазі T3.
  it.each([
    [
      "principal_key_put",
      () => ({
        sql: "SELECT simetra.principal_key_put($1, decode($2, 'hex')) ->> 'kind' AS v",
        params: [ids.P, hash()],
        passes: [{ v: "entry" }],
      }),
    ],
    [
      "principal_key_revoke",
      () => ({
        sql: "SELECT simetra.principal_key_revoke($1, NULL)::text AS v",
        params: [ids.P],
        passes: [{ v: "" }],
      }),
    ],
    [
      "principal_keys_of",
      () => ({
        sql: "SELECT count(*)::int AS v FROM simetra.principal_keys_of($1)",
        params: [ids.P],
        passes: [{ v: 1 }],
      }),
    ],
  ])("%s refuses a session with act", async (_, build) => {
    const { sql, params, passes } = build()
    const run = (claims: Record<string, unknown>) =>
      commandAs(tx.client(), claims, undefined, sql, { params })
    expect(await run(human())).toEqual({ rows: passes })
    expect(await run(agent())).toEqual(noRight)
  })
})
