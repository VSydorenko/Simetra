import { describe, expect, it } from "vitest"
import type pg from "pg"
import { compile, type CompiledModel } from "simetra/compiler"
import { renderApplyState, renderDesiredState } from "simetra/schema"
import {
  catalog,
  metaFiles,
  project,
} from "../../src/compiler/__tests__/helpers"
import { commandAs, queryAs, withRollback, claimsFor } from "./connection"
import { testProvider } from "./profile"

/**
 * Функції стану застосування для ролі команд (спека П4 §6.3, спека системної
 * схеми §3): рантайм читає застосований каталог рантайму лише через
 * `simetra.applied_runtime_catalog()`, а хеш знімка йому більше не видно. Чи
 * дає грант `EXECUTE` і чи читає `SECURITY DEFINER` marker без гранту
 * таблиці, вирішує Postgres — текст рендеру цього не доводить. Обидві форми
 * безпеки схеми: від стану застосування (без «Користувачів») і від
 * платформного шару.
 */

const MODELS: [string, Record<string, unknown>][] = [
  [
    "without the platform layer",
    { "catalogs/Party/Party.meta.json": catalog("Party") },
  ],
  [
    "with the platform layer",
    {
      "catalogs/Users/Users.meta.json": catalog("Users", {
        role: "users",
        scope: "none",
      }),
    },
  ],
]

async function model(files: Record<string, unknown>): Promise<CompiledModel> {
  const result = await compile(
    metaFiles({
      "project.meta.json": project({ database: { provider: testProvider() } }),
      ...files,
    })
  )
  expect(result.diagnostics).toEqual([])
  return result.model!
}

async function deploy(client: pg.Client, m: CompiledModel): Promise<void> {
  await client.query(`${renderDesiredState(m).sql}\n\n${renderApplyState(m)}`)
}

const READ_CATALOG = "SELECT simetra.applied_runtime_catalog() AS applied"
const READ_HASH = "SELECT simetra.applied_snapshot_hash() AS hash"
/** Будь-який JSON: функція не тлумачить каталог, лише віддає. */
const RUNTIME_CATALOG = { format: 1, objects: [] }

describe.each(MODELS)("apply state functions %s", (_, files) => {
  it("give the command role the applied runtime catalog: NULL without a row, a null catalog without one, the catalog with one", async () => {
    const m = await model(files)
    await withRollback(async (client) => {
      await deploy(client, m)
      expect(await commandAs(client, {}, undefined, READ_CATALOG)).toEqual({
        rows: [{ applied: null }],
      })
      await client.query(
        `INSERT INTO simetra.marker (format, snapshot_hash, snapshot, scope, catalog, engine_name, engine_version, fingerprint, fingerprint_version, platform_version, plan_hash)
         VALUES (1, 'hash', '{}', '{}', '{}', 'engine', '1', '{}', 1, '0', 'plan')`
      )
      expect(await commandAs(client, {}, undefined, READ_CATALOG)).toEqual({
        rows: [{ applied: { catalog: null } }],
      })
      await client.query("UPDATE simetra.marker SET runtime_catalog = $1", [
        JSON.stringify(RUNTIME_CATALOG),
      ])
      expect(await commandAs(client, {}, undefined, READ_CATALOG)).toEqual({
        rows: [{ applied: { catalog: RUNTIME_CATALOG } }],
      })
      // Без `SECURITY DEFINER` роль команд marker не прочитала б
      expect(
        await commandAs(
          client,
          {},
          undefined,
          "SELECT runtime_catalog FROM simetra.marker"
        )
      ).toMatchObject({ code: "42501" })
    })
  })

  // І-2: хеш знімка читають лише власник і адмін (обслуговування прав,
  // промоція, дрейф)
  it("refuse the command role the snapshot hash", async () => {
    const m = await model(files)
    await withRollback(async (client) => {
      await deploy(client, m)
      expect(await commandAs(client, {}, undefined, READ_HASH)).toMatchObject({
        code: "42501",
      })
    })
  })

  // І-1: роль команд — єдиний отримувач каталогу; ролі запиту — ні
  it.each(["user", "anonymous"] as const)(
    "refuse the %s role both functions",
    async (purpose) => {
      const m = await model(files)
      await withRollback(async (client) => {
        await deploy(client, m)
        for (const sql of [READ_CATALOG, READ_HASH])
          expect(
            await queryAs(client, purpose, claimsFor(purpose), sql),
            sql
          ).toEqual({ code: "42501" })
      })
    }
  )
})
