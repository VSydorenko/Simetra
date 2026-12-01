import { resolve } from "node:path"
import { withDatabaseName } from "@supabase/pg-delta"
import { betterAuth } from "better-auth"
import { anonymous } from "better-auth/plugins"
import pg from "pg"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  devSecret,
  LOGIN_SECRETS_FILE,
  runTag,
  testSuperuserUrl,
} from "../../../simetra/test/support"
import type { TestingAuthFactory } from "../testing/auth-pool"
import {
  createRunDatabase,
  prepareRunTemplate,
  type TestingLogins,
} from "../testing/run-database"
import { markDevelopmentDatabase, query, withCopy } from "./support/db"

// DB-рівень: створення баз із шаблонів, ознака в каталозі кластера й
// застосування моделі приймає лише справжній сервер
const PROJECT = resolve(
  __dirname,
  "../../../create-simetra-app/template/metadata"
)
// Ознаку бази обслуговування ставить `db:pg:start` (`dev-environment.sql`)
const ADMIN = withDatabaseName(testSuperuserUrl(), "postgres")

const logins = (): TestingLogins => ({
  owner: devSecret("SIMETRA_OWNER_DEV_PASSWORD", LOGIN_SECRETS_FILE),
  auth: devSecret("SIMETRA_AUTH_DEV_PASSWORD", LOGIN_SECRETS_FILE),
  runtime: devSecret("SIMETRA_RUNTIME_DEV_PASSWORD", LOGIN_SECRETS_FILE),
  signals: devSecret("SIMETRA_SIGNALS_DEV_PASSWORD", LOGIN_SECRETS_FILE),
})

const refusal = (code: string) => ({ name: "TestingError", code })

/** Фабрика за зразком `template/src/server/auth.ts`: сирий `Pool` як `database`. */
function appAuth(pool: pg.Pool, extra: { secondaryStorage?: unknown } = {}) {
  return betterAuth({
    database: pool,
    baseURL: "http://localhost:3000",
    secret: "simetra-test-better-auth-secret-0123456789",
    emailAndPassword: { enabled: true, disableSignUp: true },
    plugins: [anonymous()],
    rateLimit: { enabled: true, storage: "database" },
    advanced: { database: { generateId: "uuid" } },
    // Інстанс будується до міграції (спека §2), і звірка схеми на старті
    // лаяла б у лог відсутніми таблицями, які міграція саме створює
    logger: { disabled: true },
    ...(extra as object),
  })
}

const appFactory: TestingAuthFactory = (pool) => appAuth(pool)

/** База, до якої веде пул фабрики, — без доступу до її типів. */
const databaseOfPool = (pool: pg.Pool): string =>
  decodeURIComponent(
    new URL(
      (pool.options as { connectionString: string }).connectionString
    ).pathname.slice(1)
  )

const resetFlag = (database: string) =>
  query(ADMIN, `ALTER DATABASE "${database}" RESET simetra.environment`).then(
    () => undefined
  )

/** Усі бази кластера: «нічого не створено» — той самий перелік до й після. */
const databases = async (): Promise<string[]> =>
  (
    await query<{ name: string }>(
      ADMIN,
      "SELECT datname AS name FROM pg_catalog.pg_database ORDER BY 1"
    )
  ).map((r) => r.name)

async function nothingCreated(call: () => Promise<unknown>, code: string) {
  const before = await databases()
  await expect(call()).rejects.toMatchObject(refusal(code))
  expect(await databases()).toEqual(before)
}

const flagged = async (name: string): Promise<boolean> =>
  (
    await query<{ development: boolean }>(
      ADMIN,
      "SELECT EXISTS (SELECT FROM pg_catalog.pg_db_role_setting d JOIN pg_catalog.pg_database b ON b.oid = d.setdatabase WHERE b.datname = $1 AND d.setrole = 0 AND 'simetra.environment=development' = ANY (d.setconfig)) AS development",
      [name]
    )
  )[0]!.development

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("run database", () => {
  it("prepares the template once; copies are independent; drop removes everything", async () => {
    const template = await prepareRunTemplate({
      adminUrl: ADMIN,
      project: PROJECT,
      auth: appFactory,
      tag: runTag(),
      logins: logins(),
    })
    try {
      expect(template.name).toMatch(
        new RegExp(`^simetra_template_${runTag()}_[0-9a-z]{6}$`)
      )
      const [row] = await query<{ template: boolean; allowconn: boolean }>(
        ADMIN,
        "SELECT datistemplate AS template, datallowconn AS allowconn FROM pg_catalog.pg_database WHERE datname = $1",
        [template.name]
      )
      expect(row).toEqual({ template: true, allowconn: false })
      expect(await flagged(template.name)).toBe(true)

      const a = await createRunDatabase({
        adminUrl: ADMIN,
        template: template.name,
        tag: runTag(),
        logins: logins(),
      })
      const b = await createRunDatabase({
        adminUrl: ADMIN,
        template: template.name,
        tag: runTag(),
        logins: logins(),
      })
      try {
        expect(a.name).not.toBe(b.name)
        expect(a.name).toMatch(
          new RegExp(`^simetra_run_${runTag()}_[0-9a-z]{6}$`)
        )
        // Налаштування бази `TEMPLATE` не копіює: ознака — власна в кожної копії
        expect(await flagged(a.name)).toBe(true)
        expect(await flagged(b.name)).toBe(true)
        // Кожен вхід заходить у свою базу прогону своєю роллю
        for (const [key, role] of [
          ["owner", "simetra_owner"],
          ["auth", "simetra_auth"],
          ["runtime", "simetra_runtime"],
          ["signals", "simetra_signals"],
        ] as const) {
          const [who] = await query<{ user: string; db: string }>(
            a.urls[key],
            "SELECT session_user AS user, current_database() AS db"
          )
          expect(who).toEqual({ user: role, db: a.name })
        }
        // Модель застосовано, ідентичність мігровано — у копії, від шаблону
        const [state] = await query<{ hash: string | null; users: boolean }>(
          a.urls.owner,
          "SELECT simetra.applied_snapshot_hash() AS hash, to_regclass('better_auth.user') IS NOT NULL AS users"
        )
        expect(state!.hash).toMatch(/^[0-9a-f]+$/)
        expect(state!.users).toBe(true)
        // Копії незалежні: запис в одну іншої не торкається
        await query(a.urls.owner, "CREATE TABLE public.run_probe (id int)")
        const [probe] = await query<{ seen: boolean }>(
          b.urls.owner,
          "SELECT to_regclass('public.run_probe') IS NOT NULL AS seen"
        )
        expect(probe!.seen).toBe(false)
      } finally {
        await a.drop()
        await b.drop()
      }
      const left = await databases()
      expect(left).not.toContain(a.name)
      expect(left).not.toContain(b.name)
    } finally {
      await template.drop()
    }
    expect(await databases()).not.toContain(template.name)
  })

  it("refuses a copy of a template without an applied model and drops the copy", async () => {
    await withCopy("", async (url, name) => {
      await markDevelopmentDatabase(url)
      await nothingCreated(
        () =>
          createRunDatabase({
            adminUrl: ADMIN,
            template: name,
            tag: runTag(),
            logins: logins(),
          }),
        "testing.template-not-applied"
      )
    })
  })

  // І1: перевірка бази обслуговування до `CREATE DATABASE`
  it("refuses a maintenance database without the flag before creating anything", async () => {
    await withCopy("", async (_url, name) => {
      const adminUrl = withDatabaseName(testSuperuserUrl(), name)
      // Шаблон — справжній кандидат із ознакою: відмова лише через базу адміна
      await withCopy("", async (templateUrl, template) => {
        await markDevelopmentDatabase(templateUrl)
        await nothingCreated(
          () =>
            createRunDatabase({
              adminUrl,
              template,
              tag: runTag(),
              logins: logins(),
            }),
          "testing.not-development"
        )
      })
      const migrations = vi.fn()
      await nothingCreated(
        () =>
          prepareRunTemplate({
            adminUrl,
            project: PROJECT,
            auth: (pool) => {
              migrations()
              return appAuth(pool)
            },
            tag: runTag(),
            logins: logins(),
          }),
        "testing.not-development"
      )
      expect(migrations).not.toHaveBeenCalled()
    })
  })

  // І4: шаблон перевіряється окремо від бази обслуговування
  it("refuses a template without the flag even on a flagged maintenance database", async () => {
    await withCopy("", async (_url, template) => {
      await nothingCreated(
        () =>
          createRunDatabase({
            adminUrl: ADMIN,
            template,
            tag: runTag(),
            logins: logins(),
          }),
        "testing.not-development"
      )
    })
  })

  // І1, пул ідентичності: ознака зникла до міграції — міграції немає
  it("checks the new database on the identity pool before the migration", async () => {
    const migrate = vi.fn()
    await nothingCreated(
      () =>
        prepareRunTemplate({
          adminUrl: ADMIN,
          project: PROJECT,
          tag: runTag(),
          logins: logins(),
          auth: (pool) => {
            const auth = appAuth(pool)
            return {
              options: auth.options,
              $context: auth.$context.then(async (ctx) => {
                await resetFlag(databaseOfPool(pool))
                return {
                  runMigrations: async () => {
                    migrate()
                    await ctx.runMigrations()
                  },
                }
              }),
            }
          },
        }),
      "testing.not-development"
    )
    expect(migrate).not.toHaveBeenCalled()
  })

  // І1, рушій apply: ознака зникла після міграції — писач застосування
  // відмовляє на своїй транзакції
  it("checks the new database on the apply writer's own transaction", async () => {
    await nothingCreated(
      () =>
        prepareRunTemplate({
          adminUrl: ADMIN,
          project: PROJECT,
          tag: runTag(),
          logins: logins(),
          auth: (pool) => {
            const auth = appAuth(pool)
            return {
              options: auth.options,
              $context: auth.$context.then((ctx) => ({
                runMigrations: async () => {
                  await ctx.runMigrations()
                  await resetFlag(databaseOfPool(pool))
                },
              })),
            }
          },
        }),
      "testing.not-development"
    )
  })

  it("refuses an auth factory that writes outside the given pool", async () => {
    // Чужий пул — на тегованій копії: зламаний запобіжник писав би в базу,
    // яку прогін і так видаляє, а не в спільну базу стека
    await withCopy("", async (url) => {
      const other = new pg.Pool({ connectionString: url })
      try {
        for (const auth of [
          (() => appAuth(other)) satisfies TestingAuthFactory,
          ((pool) =>
            appAuth(pool, {
              secondaryStorage: {
                get: () => null,
                set: () => undefined,
                delete: () => undefined,
              },
            })) satisfies TestingAuthFactory,
        ])
          await nothingCreated(
            () =>
              prepareRunTemplate({
                adminUrl: ADMIN,
                project: PROJECT,
                auth,
                tag: runTag(),
                logins: logins(),
              }),
            "testing.auth-pool"
          )
      } finally {
        await other.end()
      }
    })
  })

  it("refuses a non-local admin URL before connecting", async () => {
    const adminUrl = "postgresql://postgres:x@db.example.invalid:5432/postgres"
    await expect(
      prepareRunTemplate({
        adminUrl,
        project: PROJECT,
        auth: appFactory,
        logins: logins(),
      })
    ).rejects.toMatchObject(refusal("testing.not-local"))
    await expect(
      createRunDatabase({ adminUrl, template: "any", logins: logins() })
    ).rejects.toMatchObject(refusal("testing.not-local"))
  })

  it("takes passwords from logins or SIMETRA_*_DEV_PASSWORD and refuses a missing one", async () => {
    await expect(
      createRunDatabase({
        adminUrl: ADMIN,
        template: "any",
        logins: { ...logins(), signals: "" },
      })
    ).rejects.toMatchObject(refusal("testing.login-missing"))
    for (const [env, value] of Object.entries({
      SIMETRA_OWNER_DEV_PASSWORD: logins().owner,
      SIMETRA_AUTH_DEV_PASSWORD: logins().auth,
      SIMETRA_RUNTIME_DEV_PASSWORD: logins().runtime,
      SIMETRA_SIGNALS_DEV_PASSWORD: "",
    }))
      vi.stubEnv(env, value)
    await expect(
      prepareRunTemplate({
        adminUrl: ADMIN,
        project: PROJECT,
        auth: appFactory,
      })
    ).rejects.toMatchObject(refusal("testing.login-missing"))
    // Повний набір змінних пропускає далі: відмова вже від бази, не від паролів
    vi.stubEnv("SIMETRA_SIGNALS_DEV_PASSWORD", logins().signals)
    await withCopy("", async (_url, template) => {
      await expect(
        createRunDatabase({ adminUrl: ADMIN, template })
      ).rejects.toMatchObject(refusal("testing.not-development"))
    })
  })
})
