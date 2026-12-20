import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildRuntimeCatalog, compile } from "simetra/compiler"
import {
  PLATFORM_ROLES,
  type MetadataRef,
  type RuntimeCatalog,
  type SessionClaims,
} from "simetra/model"
import {
  createCommandRuntime,
  fromPgPool,
  readRoleOf,
  type CommandRuntime,
} from "simetra/server"
import { numerator } from "../../../simetra/src/compiler/__tests__/helpers"
import {
  catalog,
  grant,
  objects,
  refAttribute,
  role,
  singleTenantRights,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import {
  ROLE_FILE,
  signUp,
  testProvider,
  uuid,
} from "../../../simetra/test/support"
import {
  commandRefusal,
  heldResource,
  seedUnderMaintenance,
  sessionOf,
  withModelTarget,
  withRuntimeLogin,
} from "./support/db"

/**
 * Відмови нумерації крізь справжній рантайм команд: унікальність
 * номера тримає лише реєстр, а `UNIQUE` шапки знято, тож `command.constraint`
 * `kind: "unique"` з реквізитом номера дає синтетичний запис каталогу
 * (`docs/architecture/numbering.md` «Тригери нумерації»), а `command.invalid`
 * `number-overflow` — тригер призначення. DB-рівень, бо `errcode`,
 * `CONSTRAINT`, `TABLE` і `COLUMN` помилки тригера й їхній шлях крізь
 * `mapDatabaseError` вирішує сервер. Два довідники ділять нумератор: відмову
 * дубля дає реєстр, а не таблиця одного довідника.
 */

const ALPHA: MetadataRef = { kind: "Catalog", name: "Alpha" }
const BETA: MetadataRef = { kind: "Catalog", name: "Beta" }
const ROLE_ID = uuid(7911)

const files = () => {
  const shared = { numerator: { kind: "Numerator", name: "Codes" } }
  const owned = (id: number, name: string, table: string) =>
    catalog(uuid(id), name, table, {
      scope: "none",
      ownership: ["owner"],
      ...shared,
      attributes: [
        refAttribute(id + 1, "owner", "owner_id", {
          kind: "Catalog",
          name: "Users",
        }),
      ],
    })
  return singleTenantRights(
    {
      // Довжина 3 і `autonumber`: ручне «999» доводить лічильник до межі
      "numerators/Codes/Codes.meta.json": numerator("Codes", {
        id: uuid(7910),
        numberType: "String",
        numberLength: 3,
        numberPeriodicity: "None",
        unique: true,
        autonumber: true,
      }),
      "catalogs/Alpha/Alpha.meta.json": owned(7920, "Alpha", "alpha"),
      "catalogs/Beta/Beta.meta.json": owned(7930, "Beta", "beta"),
      [ROLE_FILE("Writer")]: role(ROLE_ID, "Writer", "global", {
        grants: [
          grant(
            objects(["Catalog", "Alpha"], ["Catalog", "Beta"]),
            ["read", "create"],
            "own"
          ),
        ],
      }),
    },
    testProvider()
  )
}

interface Env {
  catalog: RuntimeCatalog
  pool: pg.Pool
  session: SessionClaims
  user: string
}

const heldEnv = () =>
  heldResource<Env>(async (use) => {
    const result = await compile(files())
    expect(result.diagnostics).toEqual([])
    const model = result.model!
    await withModelTarget(model, async (url) => {
      const owner = new pg.Client({ connectionString: url })
      await owner.connect()
      try {
        let user = ""
        await seedUnderMaintenance(owner, async () => {
          user = await signUp(owner)
          await owner.query(
            "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
            [randomUUID(), user, ROLE_ID]
          )
        })
        await withRuntimeLogin(
          url,
          [PLATFORM_ROLES.command, readRoleOf(testProvider())!],
          async (login) => {
            const pool = new pg.Pool({ connectionString: login })
            try {
              await use({
                catalog: buildRuntimeCatalog(model),
                pool,
                session: sessionOf(user),
                user,
              })
            } finally {
              await pool.end()
            }
          }
        )
      } finally {
        await owner.end()
      }
    })
  })

describe("numbering refusals through the command runtime", () => {
  const target = heldEnv()
  let env: Env
  let runtime: CommandRuntime

  beforeAll(async () => {
    env = await target.open()
    runtime = await createCommandRuntime({
      database: fromPgPool(env.pool),
      catalog: env.catalog,
    })
  }, 120_000)
  afterAll(() => target.close(), 60_000)

  const create = (object: MetadataRef, values: Record<string, unknown> = {}) =>
    runtime.run(env.session, {
      action: "create",
      object,
      id: randomUUID(),
      values: { owner: env.user, ...values },
    })

  // На двох довідниках зі спільним нумератором таблиця другого не має
  // `UNIQUE` шапки, тож дубль відхиляє лише реєстр
  it("a duplicate code in another catalog of the numerator is command.constraint unique on the code", async () => {
    await create(ALPHA, { code: "A1" })
    expect(await commandRefusal(create(BETA, { code: "A1" }))).toEqual({
      fate: "not_applied",
      code: "command.constraint",
      kind: "unique",
      attributes: ["code"],
      object: BETA,
    })
    // Той самий довідник — та сама відмова: реєстр один на нумератор
    expect(await commandRefusal(create(ALPHA, { code: "A1" }))).toEqual({
      fate: "not_applied",
      code: "command.constraint",
      kind: "unique",
      attributes: ["code"],
      object: ALPHA,
    })
  })

  it("a number that does not fit the length is command.invalid number-overflow on the code", async () => {
    await create(ALPHA, { code: "999" })
    expect(await commandRefusal(create(BETA))).toEqual({
      fate: "not_applied",
      code: "command.invalid",
      reason: "number-overflow",
      path: "code",
      pathKind: "attribute",
      object: BETA,
    })
  })
})
