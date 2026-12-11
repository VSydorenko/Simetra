import type pg from "pg"
import { PROVIDER_OWNER_ROLES, quoteIdent } from "simetra/model"
import type { EngineScope } from "simetra/schema"
import { describe, expect, it } from "vitest"
import {
  superuserClient,
  testProvider,
  testRoleName,
} from "../../../../simetra/test/support"
import { withCopy } from "../../__tests__/support/db"
import { createPgDeltaEngine } from ".."

/**
 * Коментар об'єкта кластера (роль, база, підписка) в `.sql` ворота компілятора
 * відхиляють (спека П2 §8.3), тож зворотна генерація одиниці коментаря такого
 * об'єкта писати не має. Коментарі ролі й бази лежать у `pg_shdescription`, і
 * двигун їх не витягує. Коментар підписки лежить у `pg_description` бази, двигун
 * його читає (`obj_description`), але витяг з областю схем одиниці коментаря не
 * дає. Тест тримає це з позитивним контролем: множина одиниць коментарів дорівнює
 * множині контролю (схема й в'юха з run-tag). Запасний рубіж — ворота
 * компілятора, що відмовляють гучно.
 *
 * Усе — на базі з run-tag, яку створив і витягує сам тест: коментар спільної
 * бази стека не пишемо й не затираємо.
 */

const engine = createPgDeltaEngine()
const OWNER = PROVIDER_OWNER_ROLES[testProvider()]
const schema = testRoleName("cmtsch")
const table = "note"
const view = "note_view"
const role = testRoleName("cmtrole")
const subscription = testRoleName("cmtsub")
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`

/** Рядки `pg_description` підписок, яким уже не відповідає жодна підписка. */
async function orphanSubscriptionComments(client: pg.Client) {
  const result = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM pg_description d
      WHERE d.classoid = 'pg_subscription'::regclass
        AND NOT EXISTS (SELECT 1 FROM pg_subscription s WHERE s.oid = d.objoid)`
  )
  return Number(result.rows[0]!.n)
}

describe("extract of a database with cluster object comments", () => {
  it("yields comment units only for the database objects of the control set", async () => {
    await withCopy("template template0", async (url, database) => {
      const admin = await superuserClient(database)
      const scope: EngineScope = { schemas: [schema], provider: testProvider() }
      const errors: unknown[] = []
      let roleCreated = false
      let subscriptionCreated = false
      try {
        // Власник — роль профілю: двигун відмовляє, коли власник схеми чи
        // підписки — суперкористувач
        await admin.query(
          `CREATE SCHEMA ${quoteIdent(schema)} AUTHORIZATION ${quoteIdent(OWNER)}
             CREATE TABLE ${table} (id int)
             CREATE VIEW ${view} AS SELECT id FROM ${table}`
        )
        await admin.query(
          `COMMENT ON SCHEMA ${quoteIdent(schema)} IS 'control schema'`
        )
        await admin.query(
          `COMMENT ON VIEW ${quoteIdent(schema)}.${view} IS 'control view'`
        )
        await admin.query(`CREATE ROLE ${quoteIdent(role)}`)
        roleCreated = true
        await admin.query(
          `COMMENT ON ROLE ${quoteIdent(role)} IS 'cluster role'`
        )
        await admin.query(
          `COMMENT ON DATABASE ${quoteIdent(database)} IS ${literal("cluster database")}`
        )
        await admin.query(
          `CREATE SUBSCRIPTION ${quoteIdent(subscription)} CONNECTION 'host=127.0.0.1 port=1 dbname=none' PUBLICATION nothing WITH (connect = false)`
        )
        subscriptionCreated = true
        await admin.query(
          `ALTER SUBSCRIPTION ${quoteIdent(subscription)} OWNER TO ${quoteIdent(OWNER)}`
        )
        await admin.query(
          `COMMENT ON SUBSCRIPTION ${quoteIdent(subscription)} IS 'cluster subscription'`
        )
        expect(await orphanSubscriptionComments(admin)).toBe(0)

        // Умова тесту: коментарі об'єктів кластера справді є — ролі й бази в
        // спільному каталозі (за oid створених тестом об'єктів), підписки в
        // `pg_description` бази
        const shared = await admin.query<{
          classname: string
          description: string
        }>(
          `SELECT c.relname AS classname, d.description
             FROM pg_shdescription d JOIN pg_class c ON c.oid = d.classoid
            WHERE (d.classoid = 'pg_authid'::regclass
                   AND d.objoid = (SELECT oid FROM pg_roles WHERE rolname = $1))
               OR (d.classoid = 'pg_database'::regclass
                   AND d.objoid = (SELECT oid FROM pg_database WHERE datname = $2))
            ORDER BY c.relname`,
          [role, database]
        )
        expect(shared.rows).toEqual([
          { classname: "pg_authid", description: "cluster role" },
          { classname: "pg_database", description: "cluster database" },
        ])
        const sub = await admin.query<{ description: string | null }>(
          `SELECT obj_description(oid, 'pg_subscription') AS description
             FROM pg_subscription WHERE subname = $1`,
          [subscription]
        )
        expect(sub.rows).toEqual([{ description: "cluster subscription" }])

        const extracted = await engine.extract({ url }, scope)
        const comments = extracted.model.units
          .filter((u) => u.identity.startsWith("comment:"))
          .map((u) => u.identity)
        expect(comments.sort()).toEqual(
          [`comment:schema:${schema}`, `comment:view:${schema}.${view}`].sort()
        )
      } finally {
        const run = async (sql: string) => {
          try {
            await admin.query(sql)
          } catch (error) {
            errors.push(error)
          }
        }
        if (subscriptionCreated) {
          await run(`ALTER SUBSCRIPTION ${quoteIdent(subscription)} DISABLE`)
          await run(
            `ALTER SUBSCRIPTION ${quoteIdent(subscription)} SET (slot_name = NONE)`
          )
          // DROP SUBSCRIPTION не прибирає рядок `pg_description`: знімаємо коментар
          await run(
            `COMMENT ON SUBSCRIPTION ${quoteIdent(subscription)} IS NULL`
          )
          await run(`DROP SUBSCRIPTION ${quoteIdent(subscription)}`)
          try {
            expect(await orphanSubscriptionComments(admin)).toBe(0)
          } catch (error) {
            errors.push(error)
          }
        }
        if (roleCreated) {
          await run(`COMMENT ON ROLE ${quoteIdent(role)} IS NULL`)
          await run(`DROP ROLE IF EXISTS ${quoteIdent(role)}`)
        }
        await admin.end()
      }
      // База з run-tag (разом зі схемою) падає у `withCopy`
      if (errors.length > 0) throw errors[0]
    })
  })
})
