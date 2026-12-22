import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { PLATFORM_ROLES } from "simetra/model"
import { query, withRuntimeLogin } from "./support/db"
import {
  dataToolsHelpers,
  heldEnv,
  REQUEST_ROLE,
  violations,
  type Env,
} from "./data-tools.support"

/**
 * Запобіжник ролі входу на стеку: звичайна роль входу його проходить і не
 * досягає жодної ролі в обхід RLS.
 */

describe("data tools guard on the stack", () => {
  const target = heldEnv()
  let env: Env

  beforeAll(async () => {
    env = await target.open()
  }, 180_000)
  afterAll(() => target.close(), 60_000)

  const { factsAs } = dataToolsHelpers(() => env)

  it("a login role passes the guard and reaches no role that bypasses RLS", async () => {
    await withRuntimeLogin(
      env.url,
      [PLATFORM_ROLES.command, REQUEST_ROLE],
      async (login) => {
        expect(violations(await factsAs(login))).toEqual([])
        // Жодна роль, якої сесія входу досягає, не обходить RLS
        // (суперкористувач стека не досяжний без членства)
        expect(
          await query(
            login,
            `SELECT rolname FROM pg_roles
              WHERE rolbypassrls AND pg_has_role(current_user, oid, 'MEMBER')
              ORDER BY rolname`,
            []
          )
        ).toEqual([])
      },
      "data_no_service"
    )
  })
})
