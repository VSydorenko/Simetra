import { describe, expect, it } from "vitest"
import {
  ATTRIBUTE_BUILTIN_QUERY,
  BUILTIN_EXCLUSIONS,
  REGCLASS_PARAMETER_QUERY,
  excludedBuiltin,
} from "../../src/compiler/sql/builtin-exclusions"
import {
  ATTRIBUTE_BUILTINS,
  BUILTIN_FUNCTIONS,
  REGCLASS_BUILTINS,
  VOLATILE_ATTRIBUTE_BUILTINS,
} from "../../src/compiler/sql/builtin-functions"
import {
  HEAD_BUILTINS,
  HEAD_REVIEWED_BUILTINS,
} from "../../src/compiler/sql/head-builtins"
import { PG_CATALOG_TYPES } from "../../src/compiler/sql/pg-catalog-types"
import { withRollback } from "./connection"

/**
 * Дозвільний перелік вбудованих (`docs/architecture/application-sql.md`
 * «Виклики функцій платформи») проти каталогу закріпленої версії Postgres —
 * причина DB-рівня: новий мажор, що додав чи прибрав вбудовану, — червоний тест
 * і регенерація з переглядом diff, а не мовчазний дозвіл.
 */
describe("builtin function allowlist", () => {
  it("matches pg_catalog minus the exclusions, and every excluded name exists", async () => {
    const { live, regclass } = await withRollback(async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `SELECT proname AS name
         FROM pg_proc
         WHERE pronamespace = 'pg_catalog'::regnamespace AND oid < 16384
         GROUP BY proname`
      )
      const derived = await client.query<{ name: string }>(
        REGCLASS_PARAMETER_QUERY
      )
      return {
        live: new Set(rows.map((row) => row.name)),
        regclass: new Set(derived.rows.map((row) => row.name)),
      }
    })
    // Виведений клас «аргумент `regclass`» збігається з каталогом в обидва
    // боки: перелік, згенерований над іншою версією, — червоний тест.
    expect([...REGCLASS_BUILTINS].sort()).toEqual([...regclass].sort())
    const expected = new Set(
      [...live].filter((name) => !excludedBuiltin(name, regclass))
    )
    const listed = new Set(BUILTIN_FUNCTIONS)
    expect({
      extra: BUILTIN_FUNCTIONS.filter((name) => !expected.has(name)),
      missing: [...expected].filter((name) => !listed.has(name)).sort(),
    }).toEqual({ extra: [], missing: [] })
    // Точне ім'я, якого немає в каталозі, — опечатка: виключення нічого б не
    // виключило, а справжня функція лишилася б у переліку.
    expect(
      [...BUILTIN_EXCLUSIONS.flatMap((e) => e.names), ...HEAD_BUILTINS].filter(
        (n) => !live.has(n)
      )
    ).toEqual([])
  })

  it("the names Postgres also calls as x.f match the catalog, and Postgres calls them so", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{ name: string; volatile: boolean }>(
        ATTRIBUTE_BUILTIN_QUERY
      )
      const names = (found: typeof rows) => found.map((row) => row.name).sort()
      expect([...ATTRIBUTE_BUILTINS].sort()).toEqual(names(rows))
      expect([...VOLATILE_ATTRIBUTE_BUILTINS].sort()).toEqual(
        names(rows.filter((row) => row.volatile))
      )
      const called = await client.query<{ text: string; far: string }>(
        "SELECT ('Ab'::text).lower AS text, (TIMESTAMPTZ 'epoch').age IS NOT NULL AS far"
      )
      expect(called.rows).toEqual([{ text: "ab", far: true }])
    })
  })

  it("lists in heads only names whose every overload is IMMUTABLE or that were reviewed", async () => {
    const volatile = await withRollback(async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `SELECT proname AS name
         FROM pg_proc
         WHERE pronamespace = 'pg_catalog'::regnamespace AND oid < 16384
           AND provolatile <> 'i'
         GROUP BY proname`
      )
      return new Set(rows.map((row) => row.name))
    })
    // Перевантаження, що стало STABLE чи VOLATILE з новим мажором, може
    // читати стан сесії: назва голови без рев'ю — червоний тест.
    expect(
      HEAD_BUILTINS.filter(
        (name) => volatile.has(name) && !HEAD_REVIEWED_BUILTINS.includes(name)
      )
    ).toEqual([])
  })

  // Ім'я типу, якого перелік не знає, тимчасова таблиця тіла могла б
  // затінити (`docs/architecture/application-sql.md`
  // «Дозволені оператори тіла»): перелік, згенерований над іншою версією, —
  // червоний тест в обидва боки.
  it("lists exactly the type names of pg_catalog", async () => {
    const live = await withRollback(async (client) => {
      const { rows } = await client.query<{ name: string }>(
        `SELECT typname AS name
         FROM pg_type
         WHERE typnamespace = 'pg_catalog'::regnamespace`
      )
      return rows.map((row) => row.name)
    })
    expect([...PG_CATALOG_TYPES].sort()).toEqual(live.sort())
  })
})
