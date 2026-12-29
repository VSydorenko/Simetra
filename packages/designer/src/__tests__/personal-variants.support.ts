import pg from "pg"
import { expect } from "vitest"
import {
  buildRuntimeCatalog,
  compile,
  type CompiledModel,
} from "simetra/compiler"
import { PLATFORM_ROLES, type RuntimeCatalog } from "simetra/model"
import { readRoleOf } from "simetra/server"
import {
  VARIANTS,
  VARIANTS_FILE,
  personalVariants,
} from "../../../simetra/src/compiler/__tests__/fixtures/personal-variants"
import {
  EVERYONE_ID,
  grant,
  role,
  singleTenantRights,
  USERS_FILE,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { ROLE_FILE, signUp } from "../../../simetra/test/support"
import {
  endPool,
  heldResource,
  seedUnderMaintenance,
  withModelTarget,
  withRuntimeLogin,
} from "./support/db"

/** Застосунок з об'єктом особистих документів на справжній базі. */

function files(): Map<string, string> {
  return singleTenantRights({
    [VARIANTS_FILE]: personalVariants(),
    [ROLE_FILE("Everyone")]: role(EVERYONE_ID, "Everyone", "everyUser", {
      grants: [
        grant([VARIANTS], ["read", "create", "update", "markDeletion"], "own"),
      ],
    }),
    [USERS_FILE]: {},
  })
}

export interface PersonalVariantsEnv {
  catalog: RuntimeCatalog
  model: CompiledModel
  owner: pg.Client
  pool: pg.Pool
  user: string
  /** Інша людина з тими самими правами. */
  other: string
}

/** Ціль із моделлю, вхід рантайму й двоє людей; тримає її файл тесту. */
export const heldPersonalVariants = () =>
  heldResource<PersonalVariantsEnv>(async (use) => {
    const result = await compile(files())
    expect(result.diagnostics.filter((d) => d.severity === "error")).toEqual([])
    const model = result.model!
    await withModelTarget(model, async (url) => {
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        let user = ""
        let other = ""
        await seedUnderMaintenance(owner, async () => {
          user = await signUp(owner)
          other = await signUp(owner)
        })
        await withRuntimeLogin(
          url,
          [PLATFORM_ROLES.command, readRoleOf()!],
          async (login) => {
            const pool = new pg.Pool({ connectionString: login })
            try {
              await use({
                catalog: buildRuntimeCatalog(model),
                model,
                owner,
                pool,
                user,
                other,
              })
            } finally {
              await endPool(pool)
            }
          }
        )
      } finally {
        await owner.end()
      }
    })
  })
