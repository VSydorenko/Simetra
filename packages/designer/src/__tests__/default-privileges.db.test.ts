import pg from "pg"
import {
  buildRuntimeCatalog,
  canonicalSnapshot,
  compile,
} from "simetra/compiler"
import { PROVIDER_API_ROLES } from "simetra/model"
import { executePlan, type ApplyDatabase } from "simetra/schema"
import { describe, expect, it } from "vitest"
import {
  acceptDebt,
  catalog,
  metaFiles,
  project,
  uuid,
  waitForLock,
} from "../../../simetra/test/support"
import {
  DOCS_GRANT,
  POLICY_FUNCTION,
  policyFiles,
  READ_POLICY,
} from "../../../simetra/src/compiler/__tests__/fixtures/policy-function"
import { createApplyDatabase } from "../schema-engine"
import {
  apply,
  call,
  errors,
  options,
  planned,
  projectOf,
  usePromotionCleanup,
  writeFiles,
} from "./promotion-commit.support"
import { ownerLoginOf, planOn, query, withIdentityTarget } from "./support/db"

/**
 * Глобальні типові привілеї ролі на час застосування (спека промоції §7.2
 * «Типові привілеї ролі», ADR-0199): права об'єктів плану від них не залежать,
 * а самі вони переживають застосування, репетицію й збій. Лише база: права
 * об'єкта, замок рядка каталогу й відкат дає Postgres. Обидва оракули — SQL
 * цього файлу, а не читачі платформи.
 */

usePromotionCleanup()

const USER = PROVIDER_API_ROLES.user
const ANON = PROVIDER_API_ROLES.anonymous

const HUE = {
  id: uuid(9801),
  kind: "PgEnum",
  name: "Hue",
  physicalName: "hue",
  values: ["red", "green"],
}

/** Модель #1185: функція політики читає таблиці того самого плану. */
const policyModel = () => {
  const files = policyFiles(POLICY_FUNCTION() + READ_POLICY() + DOCS_GRANT())
  files.set("pg-enums/Hue/Hue.meta.json", JSON.stringify(HUE))
  return acceptDebt(files)
}

/** Модель #167: без функції політики, тож відмовляла саме схема. */
const usersModel = () =>
  acceptDebt(
    metaFiles({
      "project.meta.json": project(),
      "catalogs/Users/Users.meta.json": catalog("Users", {
        physicalName: "users",
        role: "users",
        scope: "none",
      }),
    })
  )

/** Рядки глобальних типових привілеїв ролі сесії, як їх зберігає каталог. */
const defaultPrivileges = (url: string) =>
  query<{ kind: string; acl: string }>(
    url,
    `SELECT defaclobjtype::text AS kind, defaclacl::text AS acl
       FROM pg_default_acl
      WHERE defaclnamespace = 0 AND defaclrole = current_user::regrole
      ORDER BY defaclobjtype::text COLLATE "C"`
  )

/**
 * Дієві права кожного об'єкта поза системними схемами рядком «вид об'єкт:
 * одержувач=право». Об'єкт без жодного права теж дає рядок.
 */
const objectRights = async (url: string): Promise<string[]> =>
  (
    await query<{ line: string }>(
      url,
      `SELECT o.kind || ' ' || o.name || ': ' || coalesce((
          SELECT string_agg(g.item, ', ' ORDER BY g.item) FROM (
            SELECT CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END
              || '=' || x.privilege_type || CASE WHEN x.is_grantable THEN '*' ELSE '' END AS item
            FROM aclexplode(o.acl) x) g), 'none') AS line
        FROM (
          SELECT 'schema' AS kind, n.nspname::text AS name, n.nspname,
                 coalesce(n.nspacl, acldefault('n', n.nspowner)) AS acl
            FROM pg_namespace n
          UNION ALL
          SELECT CASE WHEN c.relkind = 'S' THEN 'sequence' ELSE 'relation' END,
                 c.oid::regclass::text, n.nspname,
                 coalesce(c.relacl, acldefault((CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END)::"char", c.relowner))
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S')
          UNION ALL
          SELECT 'function', p.oid::regprocedure::text, n.nspname,
                 coalesce(p.proacl, acldefault('f', p.proowner))
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          UNION ALL
          SELECT 'type', t.oid::regtype::text, n.nspname,
                 coalesce(t.typacl, acldefault('T', t.typowner))
            FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
           WHERE t.typtype IN ('e', 'd')
        ) o
       WHERE o.nspname !~ '^pg_' AND o.nspname <> 'information_schema'
       ORDER BY 1`
    )
  ).map((r) => r.line)

const onTarget = <T>(fn: (url: string) => Promise<T>): Promise<T> =>
  withIdentityTarget((target) => fn(ownerLoginOf(target)))

/** Права об'єктів контрольної бази: той самий проєкт без типових привілеїв. */
const controlRights = (dir: string): Promise<string[]> =>
  onTarget(async (url) => {
    expect(await defaultPrivileges(url)).toEqual([])
    const applied = await apply(dir, url, await planned(dir, url))
    expect(errors(applied)).toEqual([])
    return objectRights(url)
  })

describe("global default privileges of the applying role", () => {
  it("leave no trace on the plan's objects and survive a rehearsal, an apply and a failed step (#1185)", async () => {
    const files = await policyModel()
    const dir = await projectOf(files)
    const control = await controlRights(dir)
    // Контроль оракула: об'єкти всіх видів, на які діють типові привілеї
    for (const line of [
      /^schema sets: /,
      /^relation docs: /,
      /^sequence simetra\.ledger_id_seq: /,
      /^function sets\.f\(\): /,
      /^type hue: /,
    ])
      expect(control.filter((l) => line.test(l))).toHaveLength(1)

    await onTarget(async (url) => {
      await query(
        url,
        `ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO ${USER} WITH GRANT OPTION;
         ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO ${USER};
         ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM CURRENT_USER;
         ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
         ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO ${ANON};
         ALTER DEFAULT PRIVILEGES REVOKE USAGE ON TYPES FROM PUBLIC;`
      )
      const before = await defaultPrivileges(url)
      expect(before.map((r) => r.kind)).toEqual(["S", "T", "f", "n", "r"])
      // Обидва випадки, які губить звичайний читач: порожній перелік і
      // `GRANT OPTION`
      expect(before.find((r) => r.kind === "S")!.acl).toBe("{}")
      expect(before.find((r) => r.kind === "n")!.acl).toContain(`${USER}=U*/`)

      const data = await planned(dir, url)
      const rehearsed = await apply(dir, url, data, { rehearse: true })
      expect(errors(rehearsed)).toEqual([])
      expect(await defaultPrivileges(url)).toEqual(before)

      const applied = await apply(dir, url, data)
      expect(errors(applied)).toEqual([])
      expect(await objectRights(url)).toEqual(control)
      expect(await defaultPrivileges(url)).toEqual(before)
      const again = await call("plan", {}, options(dir, url))
      expect(again.data).toMatchObject({ unchanged: true })

      // Збій кроку, причина якого є лише на цілі: рядок порушує обмеження,
      // якого копія доказу без даних не бачить
      const row = uuid(9802)
      await query(
        url,
        `INSERT INTO public.docs (id, team_id) VALUES ('${row}', '${row}')`
      )
      const path = "custom-tables/Docs/Docs.meta.json"
      const docs = {
        ...(JSON.parse(files.get(path)!) as Record<string, unknown>),
        checks: [{ name: "docs_team_check", expression: "team_id <> id" }],
      }
      await writeFiles(dir, new Map([[path, JSON.stringify(docs)]]))
      const failed = await apply(dir, url, await planned(dir, url))
      expect(errors(failed)).toEqual(["apply.step-failed"])
      expect(failed.diagnostics[0]!.params).toMatchObject({ sqlstate: "23514" })
      expect(await defaultPrivileges(url)).toEqual(before)
    })
  }, 240_000)

  it("on schemas leave no trace on a schema the plan creates (#167)", async () => {
    const dir = await projectOf(await usersModel())
    const control = await controlRights(dir)
    await onTarget(async (url) => {
      await query(
        url,
        `ALTER DEFAULT PRIVILEGES GRANT CREATE ON SCHEMAS TO ${ANON}`
      )
      const before = await defaultPrivileges(url)
      expect(before).toHaveLength(1)
      const applied = await apply(dir, url, await planned(dir, url))
      expect(errors(applied)).toEqual([])
      expect(await objectRights(url)).toEqual(control)
      expect(await defaultPrivileges(url)).toEqual(before)
    })
  }, 120_000)

  /**
   * Порт, що зупиняє застосування між читанням стану й нейтралізацією: саме
   * там чужа зміна, якої замок не тримає, зникла б мовчки.
   */
  function pausedBeforeNeutralizing(pause: () => Promise<void>): {
    db: ApplyDatabase
    reached: () => boolean
  } {
    const inner = createApplyDatabase({ readOnly: false })
    let reached = false
    return {
      reached: () => reached,
      db: {
        statement: (target, sql) => inner.statement(target, sql),
        transaction: (target, end, fn) =>
          inner.transaction(target, end, (tx) =>
            fn({
              extract: (scope) => tx.extract(scope),
              query: async (sql, params) => {
                if (
                  !reached &&
                  sql.startsWith("ALTER DEFAULT PRIVILEGES REVOKE ALL ON ")
                ) {
                  reached = true
                  await pause()
                }
                return tx.query(sql, params)
              },
            })
          ),
      },
    }
  }

  it("changed by another session during an apply never lose that change silently", async () => {
    const { model } = await compile(await policyModel())
    await onTarget(async (url) => {
      await query(
        url,
        `ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO ${USER}`
      )
      // Типові привілеї в план не входять: один план — на обидва застосування
      const outcome = await planOn(url, model!)
      if (outcome.status !== "planned")
        throw new Error(JSON.stringify(outcome.diagnostics))
      const { artifact } = outcome
      const run = (db: ApplyDatabase) =>
        executePlan(db, { url }, artifact, {
          mode: "apply",
          planHash: artifact.planHash,
          allow: artifact.requiredPermissions,
          snapshot: canonicalSnapshot(model!),
          runtimeCatalog: buildRuntimeCatalog(model!),
        })
      const admin = new pg.Client({ connectionString: url })
      const observer = new pg.Client({ connectionString: url })
      await admin.connect()
      await observer.connect()
      try {
        // Рядок виду, якого до застосування не було, замок не тримає: його не
        // чіпають, а звірка відмовляє застосуванню
        const added = pausedBeforeNeutralizing(async () => {
          await admin.query(
            `ALTER DEFAULT PRIVILEGES GRANT USAGE ON TYPES TO ${USER}`
          )
        })
        const refused = await run(added.db)
        expect(added.reached()).toBe(true)
        expect(refused).toMatchObject({
          status: "refused",
          diagnostics: [
            {
              code: "apply.default-privileges",
              params: { stage: "neutralize" },
            },
          ],
        })
        const before = await defaultPrivileges(url)
        expect(before.map((r) => r.kind)).toEqual(["T", "f"])
        expect(before[0]!.acl).toContain(`${USER}=U/`)
        expect(before[1]!.acl).toContain(`${USER}=X/`)

        // Наявний рядок під замком: чекає й падає інша сесія. Зміна не
        // повертає вид до вбудованого: зняття рядка бере ще й замок об'єкта,
        // і тоді конфлікт виходить взаємним блокуванням (`40P01`)
        const { rows } = await admin.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid"
        )
        let change: Promise<string> = Promise.resolve("not started")
        const held = pausedBeforeNeutralizing(async () => {
          change = admin
            .query(
              `ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO ${ANON}`
            )
            .then(
              () => "changed",
              (error: pg.DatabaseError) => error.code ?? error.message
            )
          await Promise.race([change, waitForLock(observer, rows[0]!.pid)])
        })
        expect(await run(held.db)).toMatchObject({ status: "committed" })
        expect(held.reached()).toBe(true)
        expect(await change).toBe("XX000")
        expect(await defaultPrivileges(url)).toEqual(before)
      } finally {
        await admin.end()
        await observer.end()
      }
    })
  }, 180_000)
})
