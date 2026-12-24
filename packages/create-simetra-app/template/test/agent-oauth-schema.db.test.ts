import type { RunDatabase } from "@simetrajs/designer/testing"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { migrateAgentOauth } from "../scripts/db-setup-steps.mjs"
import { asAdmin, openRunDatabase } from "./run-database"

/**
 * Крок `db:setup` над файлом `schema.sql` пакета. DB-рівень: що DDL приймає
 * Postgres під роллю `simetra_auth` і що повтор нічого не ламає, unit-тест не
 * доведе. Сам крок повторюється після кожного оновлення пакета.
 */

let db: RunDatabase | undefined

beforeAll(async () => {
  db = await openRunDatabase()
})
afterAll(() => db?.drop(), 60_000)

const tables = () =>
  asAdmin(db!.name, async (client) =>
    (
      await client.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'agent_oauth'
          ORDER BY tablename`
      )
    ).rows.map((row) => row.tablename as string)
  )

describe("migrateAgentOauth", () => {
  it("creates both tables and runs again over them", async () => {
    // Без цього кейс був би зеленим і з кроком, що нічого не робить
    expect(await tables()).toEqual([])
    await migrateAgentOauth(db!.urls.auth)
    await migrateAgentOauth(db!.urls.auth)
    expect(await tables()).toEqual(["agent_grants", "models"])
  })
})
