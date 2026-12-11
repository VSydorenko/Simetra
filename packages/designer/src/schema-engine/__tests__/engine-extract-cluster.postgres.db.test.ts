import type pg from "pg"
import { PROVIDER_OWNER_ROLES, quoteIdent } from "simetra/model"
import type { EngineScope } from "simetra/schema"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  superuserClient,
  testDatabaseUrl,
  testProvider,
  testRoleName,
} from "../../../../simetra/test/support"
import { createPgDeltaEngine } from ".."

/**
 * Коментар об'єкта кластера (роль, база, підписка) в `.sql` ворота компілятора
 * відхиляють (спека П2 §8.3), тож зворотна генерація одиниці коментаря такого
 * об'єкта писати не має. Двигун коментарів ролі й бази не витягує, а коментар
 * підписки читає з `pg_description`, тоді як Postgres кладе його в
 * `pg_shdescription`. Тест тримає цей факт: коментарі в `pg_shdescription`
 * справді є, а множина одиниць коментарів витягу дорівнює множині контролю —
 * коментарю схеми й в'юхи з тегом прогону.
 */

const engine = createPgDeltaEngine()
const schema = testRoleName("cmtsch")
const table = "note"
const view = "note_view"
const role = testRoleName("cmtrole")
const subscription = testRoleName("cmtsub")
const scope: EngineScope = { schemas: [schema], provider: testProvider() }
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`

let admin: pg.Client
let database = ""
let subscriptionCreated = false

beforeAll(async () => {
  admin = await superuserClient(new URL(testDatabaseUrl()).pathname.slice(1))
  database = (
    await admin.query<{ db: string }>("SELECT current_database() AS db")
  ).rows[0]!.db
  // Власник — роль профілю: двигун відмовляє, коли власник схеми — суперкористувач
  await admin.query(
    `CREATE SCHEMA ${quoteIdent(schema)} AUTHORIZATION ${quoteIdent(PROVIDER_OWNER_ROLES[testProvider()])}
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
  await admin.query(`COMMENT ON ROLE ${quoteIdent(role)} IS 'cluster role'`)
  await admin.query(
    `COMMENT ON DATABASE ${quoteIdent(database)} IS ${literal("cluster database")}`
  )
  await admin.query(
    `CREATE SUBSCRIPTION ${quoteIdent(subscription)} CONNECTION 'host=127.0.0.1 port=1 dbname=none' PUBLICATION nothing WITH (connect = false)`
  )
  subscriptionCreated = true
  await admin.query(
    `ALTER SUBSCRIPTION ${quoteIdent(subscription)} OWNER TO ${quoteIdent(PROVIDER_OWNER_ROLES[testProvider()])}`
  )
  await admin.query(
    `COMMENT ON SUBSCRIPTION ${quoteIdent(subscription)} IS 'cluster subscription'`
  )
})

afterAll(async () => {
  if (admin === undefined) return
  const errors: unknown[] = []
  const run = async (sql: string) => {
    try {
      await admin.query(sql)
    } catch (error) {
      errors.push(error)
    }
  }
  try {
    if (subscriptionCreated) {
      await run(`ALTER SUBSCRIPTION ${quoteIdent(subscription)} DISABLE`)
      await run(
        `ALTER SUBSCRIPTION ${quoteIdent(subscription)} SET (slot_name = NONE)`
      )
      // DROP SUBSCRIPTION не прибирає рядок pg_description: знімаємо коментар до нього
      await run(`COMMENT ON SUBSCRIPTION ${quoteIdent(subscription)} IS NULL`)
      await run(`DROP SUBSCRIPTION ${quoteIdent(subscription)}`)
    }
    // Коментар бази — стан кластера, не схеми: знімаємо явно
    if (database !== "")
      await run(`COMMENT ON DATABASE ${quoteIdent(database)} IS NULL`)
    await run(`DROP ROLE IF EXISTS ${quoteIdent(role)}`)
    await run(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`)
  } finally {
    await admin.end()
  }
  if (errors.length > 0) throw errors[0]
})

describe("extract of a database with cluster object comments", () => {
  it("yields comment units only for the database objects of the control set", async () => {
    // Умова тесту: коментарі об'єктів кластера лежать у спільному каталозі
    const shared = await admin.query<{
      classname: string
      description: string
    }>(
      `SELECT c.relname AS classname, d.description
         FROM pg_shdescription d JOIN pg_class c ON c.oid = d.classoid
        WHERE d.description IN ('cluster role', 'cluster database')
        ORDER BY d.description`
    )
    expect(shared.rows).toEqual([
      { classname: "pg_database", description: "cluster database" },
      { classname: "pg_authid", description: "cluster role" },
    ])

    const sub = await admin.query<{ description: string | null }>(
      `SELECT obj_description(oid, 'pg_subscription') AS description
         FROM pg_subscription WHERE subname = $1`,
      [subscription]
    )
    expect(sub.rows).toEqual([{ description: "cluster subscription" }])

    const extracted = await engine.extract({ url: testDatabaseUrl() }, scope)
    const comments = extracted.model.units
      .filter((u) => u.identity.startsWith("comment:"))
      .map((u) => u.identity)
    expect(comments.sort()).toEqual(
      [`comment:schema:${schema}`, `comment:view:${schema}.${view}`].sort()
    )
  })
})
