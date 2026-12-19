import { afterAll, describe, expect, it } from "vitest"
import pg from "pg"
import { PINNED_SESSION_SETTINGS } from "simetra/model"
import { ID, sample } from "../../src/server/__tests__/fixtures"
import {
  fromPgPool,
  normalizeError,
  type DatabaseClient,
} from "../../src/server/port"
import { decodeCoreRow } from "../../src/server/decode"
import { readSetupStatement } from "../../src/server/db-transaction"
import type { ClaimsText } from "../../src/server/transaction"
import { testDatabaseUrl, withSessionOptions } from "./connection"

/**
 * Контракт порту команд (рішення Р19): що рядок ядра доходить до `decodeCoreRow`
 * незмінним за будь-яких парсерів типів `pg` host-а і за будь-яких
 * `bytea_output`/`TimeZone`/`extra_float_digits` сесії пулу, вирішують Postgres і драйвер — unit-фейк
 * цього не доводить. Таблиць не треба: рядок у формі ядра будується з літералів
 * (`to_jsonb(row) || <numeric/bigint текстом>`, як `rowJson` генератора ядра).
 */

// Типи, які host міг перевизначити на пулі. Серед них і `text` (25), у
// якому ядро віддає рядок: порт, що покладається на парсер пулу (а не ставить
// свої на рівні запиту), отримав би тут `{ custom }` замість рядка й
// почервонів би. Тест доводить, що рядок ядра доходить до `decodeCoreRow` текстом
// Postgres за будь-яких парсерів host-а, а не лише за типових.
const PARSED_OIDS = new Set([
  16, // bool
  17, // bytea
  25, // text
  20, // int8
  114, // json
  1016, // int8[]
  1082, // date
  1184, // timestamptz
  1231, // numeric[]
  1700, // numeric
  3802, // jsonb
])

// Сесія пулу навмисно не та, що потрібна ядру: `escape` дав би інший `bytea`,
// пояс сесії — інший запис моменту, `extra_float_digits = -3` (як від
// `ALTER ROLE … SET` ролі входу) — округлене `double precision`; крок 2
// транзакції ставить свої локально.
// Налаштування дописуються до `options` адреси: ключ `options` конфігу `pg`
// адреса перекрила б, а перезапис адреси загубив би її стартову роль
const SESSION =
  "-c bytea_output=escape -c TimeZone=Asia/Tokyo -c extra_float_digits=-3"
const SESSION_URL = withSessionOptions(testDatabaseUrl(), SESSION)

const pools = [
  new pg.Pool({ connectionString: SESSION_URL }),
  new pg.Pool({
    connectionString: SESSION_URL,
    types: {
      getTypeParser: ((oid: number, format?: "text" | "binary") =>
        PARSED_OIDS.has(oid)
          ? (value: string) => ({ custom: value })
          : pg.types.getTypeParser(
              oid,
              format
            )) as typeof pg.types.getTypeParser,
    },
  }),
]

afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()))
})

// Крок 2 — справжній оператор налаштування транзакції (той самий
// `CLAIMS_TEXT`, що й у команди), не копія переліку. Роль — поточна роль
// входу: `set_config('role', …)` на себе дозволене завжди.
async function step2(client: DatabaseClient): Promise<void> {
  const role = (await client.query("SELECT current_user AS r")).rows[0]!
    .r as string
  const { text, params } = readSetupStatement(
    "{}" as ClaimsText,
    15_000,
    16_000,
    role
  )
  await client.query(text, params)
}

const ROW = `SELECT (to_jsonb(r) || jsonb_build_object(
    'version', r.version::text,
    'amount_col', r.amount_col::text,
    'big_col', r.big_col::text,
    'bigs_col', r.bigs_col::text[]))::text AS r
  FROM (SELECT
    $1::uuid AS id,
    7::bigint AS version,
    '12345678901234567890.0123456789'::numeric(30,10) AS amount_col,
    9007199254740993::bigint AS big_col,
    '{1,9007199254740993}'::bigint[] AS bigs_col,
    '{"a": [1, "x", null, {"b": true}]}'::jsonb AS payload_col,
    '\\x00ff'::bytea AS blob_col,
    '2026-10-31 10:00:00+02'::timestamptz AS at_col,
    '2026-02-28'::date AS day_col,
    '{1,NULL,3}'::integer[] AS tags_col,
    'open'::text AS status_col) r`

describe("CommandDatabase over pg.Pool", () => {
  it.each(pools.map((p, i) => [i === 0 ? "default" : "custom", p] as const))(
    "a core row decodes the same with %s type parsers",
    async (_, pool) => {
      const client = await fromPgPool(pool).connect()
      try {
        await client.query("BEGIN")
        // Сесія пулу справді не та, що потрібна ядру: інакше кроку 2 нічого
        // доводити
        expect(
          (
            await client.query(
              "SELECT current_setting('bytea_output') AS bytea, current_setting('TimeZone') AS zone"
            )
          ).rows
        ).toEqual([{ bytea: "escape", zone: "Asia/Tokyo" }])
        // Без кроку 2 — форма сесії: доводить, що крок 2 щось змінює. Сирий
        // текст, бо декодер нормалізує момент і різниця поясу в ньому зникає.
        const session = await client.query(ROW, [ID])
        expect(JSON.parse(session.rows[0]!.r as string)).toMatchObject({
          blob_col: "\\000\\377",
          at_col: "2026-10-31T17:00:00+09:00",
        })
        await step2(client)
        const { rows, command } = await client.query(ROW, [ID])
        expect(command).toBe("SELECT")
        expect(typeof rows[0]!.r).toBe("string")
        expect(decodeCoreRow(sample, JSON.parse(rows[0]!.r as string))).toEqual(
          {
            ref: ID,
            version: 7,
            amount: "12345678901234567890.0123456789",
            big: 9007199254740993n,
            bigs: [1n, 9007199254740993n],
            payload: { a: [1, "x", null, { b: true }] },
            blob: "\\x00ff",
            at: "2026-10-31T08:00:00.000000Z",
            day: "2026-02-28",
            tags: [1, null, 3],
            status: "Open",
          }
        )
        // `bool` (16) перевизначено на пулі: порт однаково віддає текст Postgres.
        expect((await client.query("SELECT true AS b")).rows).toEqual([
          { b: "t" },
        ])
        expect((await client.query("COMMIT")).command).toBe("COMMIT")
      } finally {
        client.release()
      }
    }
  )

  it("pins every setting of PINNED_SESSION_SETTINGS over the login role's values", async () => {
    // Закріплені налаштування: сусідні `double precision`, які `extra_float_digits = -3` зливає
    // в один текст, — хибний збіг CAS за полями (рівність закодованих
    // `to_jsonb`, як у `rowJson` ядра) і втрата точності в результаті.
    const exact = "0.30000000000000004"
    const neighbour = "0.3"
    const compare = `SELECT to_jsonb($1::float8)::text AS encoded,
        to_jsonb($1::float8) IS DISTINCT FROM to_jsonb($1::float8) AS equal_differs,
        to_jsonb($1::float8) IS DISTINCT FROM to_jsonb($2::float8) AS neighbour_differs`
    const client = await fromPgPool(pools[0]!).connect()
    try {
      await client.query("BEGIN")
      expect(
        (
          await client.query(
            "SELECT current_setting('extra_float_digits') AS d"
          )
        ).rows
      ).toEqual([{ d: "-3" }])
      // Без кроку 2 — збіг сусідів: доводить, що кроку 2 є що змінювати.
      expect((await client.query(compare, [exact, neighbour])).rows).toEqual([
        { encoded: "0.3", equal_differs: "f", neighbour_differs: "f" },
      ])
      await step2(client)
      expect((await client.query(compare, [exact, neighbour])).rows).toEqual([
        { encoded: exact, equal_differs: "f", neighbour_differs: "t" },
      ])
      // Кожне налаштування переліку — у значенні T0 і ставиться будь-якою
      // роллю (`context = 'user'`), не лише суперкористувачем.
      const names = PINNED_SESSION_SETTINGS.map((s) => s.name)
      const { rows } = await client.query(
        `SELECT n AS name, pg_catalog.current_setting(n) AS value,
            (SELECT context FROM pg_catalog.pg_settings
              WHERE lower(name) = lower(n)) AS context
          FROM jsonb_array_elements_text($1::jsonb) WITH ORDINALITY AS t(n, i)
          ORDER BY i`,
        [JSON.stringify(names)]
      )
      expect(rows).toEqual(
        PINNED_SESSION_SETTINGS.map(({ name, value }) => ({
          name,
          value,
          context: "user",
        }))
      )
      expect((await client.query("ROLLBACK")).command).toBe("ROLLBACK")
    } finally {
      client.release()
    }
  })

  it("RAISE … USING DETAIL, HINT reaches normalizeError", async () => {
    const client = await fromPgPool(pools[0]!).connect()
    let thrown: unknown
    try {
      await client.query(
        `DO $$ BEGIN RAISE EXCEPTION 'command.conflict' USING ERRCODE = 'P0001', DETAIL = 'version', HINT = '7'; END $$`
      )
    } catch (error) {
      thrown = error
    } finally {
      client.release()
    }
    expect(normalizeError(thrown)).toEqual({
      code: "P0001",
      message: "command.conflict",
      detail: "version",
      hint: "7",
      connectionLost: false,
    })
  })
})
