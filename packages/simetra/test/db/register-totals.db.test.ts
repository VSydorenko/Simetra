import { describe, expect, it } from "vitest"
import type pg from "pg"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  TOUCHED_KEYS_SETTING,
} from "simetra/model"
import {
  CASH_ID,
  LEDGER_ID,
  STOCK_ID,
  registersK4,
  unscopedRegistersK4,
} from "../../src/compiler/__tests__/fixtures/registers-k4"
import {
  KEY_CODE_BUILTINS,
  KEY_CODE_TEXT_CASTS,
} from "../../src/compiler/totals-units"
import { signUp } from "./auth"
import { readCatalog } from "./catalog"
import { expectCatalogMatchesSnapshot, inSchemas } from "./compare"
import { withRollback } from "./connection"
import { planNodes } from "./explain-plan"
import { testProvider } from "./profile"
import {
  type Divergence,
  JAN,
  type Row,
  attempt,
  deploy,
  insert,
  organization,
  recorder,
  stock,
  touched,
  verify,
} from "./register-totals.support"

/**
 * Тригер підсумків на справжньому Postgres (`docs/architecture/registers.md`
 * «Таблиці й правила компілятора»): DB, бо доказ — що виконує й планує сам рушій (таблиці
 * переходу, `ON CONFLICT` з `NULLS NOT DISTINCT`, налаштування транзакції,
 * індекси виразу). Рухи пише власник напряму: оболонки проведення не будує.
 */

describe("register totals: deployed shape", () => {
  it.each([
    ["scoped", registersK4],
    ["unscoped", unscopedRegistersK4],
  ])(
    "%s: the catalog matches the snapshot, key code indexes in pg_get_indexdef form",
    async (_, fixture) => {
      await withRollback(async (client) => {
        const model = await deploy(client, fixture(testProvider()))
        expectCatalogMatchesSnapshot(
          await readCatalog(client, ["public"]),
          inSchemas(model.physical, ["public"])
        )
        // Рушій читає ключі індексів з порожнім `search_path`; знімок мусить
        // дати той самий текст, інакше кожен план бачив би зміну індексу.
        await client.query("SET LOCAL search_path = ''")
        const { rows } = await client.query<{ name: string; key: string }>(
          `SELECT ic.relname AS name, pg_get_indexdef(i.indexrelid, 1, false) AS key
             FROM pg_index i
             JOIN pg_class ic ON ic.oid = i.indexrelid
             JOIN pg_namespace n ON n.oid = ic.relnamespace
            WHERE n.nspname = 'public' AND i.indkey[0] = 0
            ORDER BY 1`
        )
        const expected = model.physical.tables
          .flatMap((t) => t.indexes)
          .flatMap((index) => {
            const key = index.keys[0]!
            return "expression" in key
              ? [{ name: index.name, key: key.expression }]
              : []
          })
          .sort((a, b) => (a.name < b.name ? -1 : 1))
        expect(expected.length).toBeGreaterThan(0)
        expect(rows).toEqual(expected)
      })
    }
  )
})

/** Підсумки й обороти `Stock` організації: лише мітка й числа, як текст. */
async function stockState(client: pg.Client, org: string) {
  const totals = await client.query(
    `SELECT label, qty::text FROM public.stock_totals WHERE org_id = $1
      ORDER BY label COLLATE "C" NULLS FIRST`,
    [org]
  )
  const turnovers = await client.query(
    `SELECT label, month::text, qty_receipt::text AS receipt, qty_expense::text AS expense
       FROM public.stock_turnovers_month WHERE org_id = $1
      ORDER BY label COLLATE "C" NULLS FIRST, month`,
    [org]
  )
  return { totals: totals.rows, turnovers: turnovers.rows }
}

/** Код ключа `Stock` над значеннями (носій, мітка, момент, байти, число, масив). */
async function stockCode(
  client: pg.Client,
  key: {
    org: string
    label?: string | null
    at?: string | null
    blob?: string | null
    amount?: string | null
    tags?: string | null
  }
): Promise<string> {
  const { rows } = await client.query<{ code: string }>(
    `SELECT public.stock_simetra_key_code($1::uuid, $2::varchar, $3::timestamptz, $4::bytea, $5::numeric, $6::text[]) AS code`,
    [
      key.org,
      key.label ?? null,
      key.at ?? null,
      key.blob ?? null,
      key.amount ?? null,
      key.tags ?? null,
    ]
  )
  return rows[0]!.code
}

const stockKey = (sale: string) => `${STOCK_ID}:sale:${sale}`

describe("register totals: the trigger", () => {
  it("totals and turnovers follow a mixed sequence of statements (balance)", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      await insert(client, "stock", [
        stock(org, sale, 1, { label: "x", qty: 10 }),
        stock(org, sale, 2, { label: "x", qty: 3, movement_type: "Expense" }),
        stock(org, sale, 3, { label: "y", qty: 5 }),
      ])
      const row = (label: string, qty: string) => ({ label, qty })
      const month = (label: string, receipt: string, expense: string) => ({
        label,
        month: "2026-01-01",
        receipt,
        expense,
      })
      expect(await stockState(client, org)).toEqual({
        totals: [row("x", "7.000"), row("y", "5.000")],
        turnovers: [
          month("x", "10.000", "3.000"),
          month("y", "5.000", "0.000"),
        ],
      })
      // Зміна виміру: старий ключ обнуляється й зникає, новий з'являється.
      await client.query(
        "UPDATE public.stock SET label = 'z' WHERE recorder_id = $1 AND line_number = 3",
        [sale]
      )
      expect(await stockState(client, org)).toEqual({
        totals: [row("x", "7.000"), row("z", "5.000")],
        turnovers: [
          month("x", "10.000", "3.000"),
          month("z", "5.000", "0.000"),
        ],
      })
      // Зміна ресурсу.
      await client.query(
        "UPDATE public.stock SET qty = 12 WHERE recorder_id = $1 AND line_number = 1",
        [sale]
      )
      expect((await stockState(client, org)).totals[0]).toEqual(
        row("x", "9.000")
      )
      // Неактивна витрата в підсумки не входить.
      await client.query(
        "UPDATE public.stock SET active = false WHERE recorder_id = $1 AND line_number = 2",
        [sale]
      )
      expect(await stockState(client, org)).toEqual({
        totals: [row("x", "12.000"), row("z", "5.000")],
        turnovers: [
          month("x", "12.000", "0.000"),
          month("z", "5.000", "0.000"),
        ],
      })
      // Зміна виду руху разом з активністю: витрата стає приходом.
      await client.query(
        "UPDATE public.stock SET active = true, movement_type = 'Receipt' WHERE recorder_id = $1 AND line_number = 2",
        [sale]
      )
      expect(await stockState(client, org)).toEqual({
        totals: [row("x", "15.000"), row("z", "5.000")],
        turnovers: [
          month("x", "15.000", "0.000"),
          month("z", "5.000", "0.000"),
        ],
      })
      await client.query(
        "DELETE FROM public.stock WHERE recorder_id = $1 AND line_number = 3",
        [sale]
      )
      expect(await stockState(client, org)).toEqual({
        totals: [row("x", "15.000")],
        turnovers: [month("x", "15.000", "0.000")],
      })
      expect(await verify(client, "stock")).toEqual([])
    })
  })

  it("a turnover register keeps the net per month and writes no touched keys", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      const sales = (line: number, overrides: Row) => ({
        org_id: org,
        period: JAN,
        recorder_type: "sale",
        recorder_id: sale,
        line_number: line,
        active: true,
        label: "x",
        qty: 1,
        ...overrides,
      })
      const state = async () =>
        (
          await client.query(
            `SELECT label, month::text, qty::text FROM public.sales_turnovers_month
              WHERE org_id = $1 ORDER BY label, month`,
            [org]
          )
        ).rows
      await insert(client, "sales", [
        sales(1, { qty: 4 }),
        sales(2, { qty: 6, period: "2026-02-10 12:00:00+00" }),
        sales(3, { qty: 2, active: false }),
      ])
      expect(await state()).toEqual([
        { label: "x", month: "2026-01-01", qty: "4.000" },
        { label: "x", month: "2026-02-01", qty: "6.000" },
      ])
      await client.query(
        "UPDATE public.sales SET active = NOT active, qty = qty + 1 WHERE recorder_id = $1",
        [sale]
      )
      expect(await state()).toEqual([
        { label: "x", month: "2026-01-01", qty: "3.000" },
      ])
      expect(await verify(client, "sales")).toEqual([])
      await client.query("DELETE FROM public.sales WHERE recorder_id = $1", [
        sale,
      ])
      expect(await state()).toEqual([])
      expect(await touched(client)).toEqual({})
    })
  })

  it("a NULL dimension is one row of totals and turnovers through the whole cycle", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      await insert(client, "stock", [stock(org, sale, 1, { qty: 2 })])
      await insert(client, "stock", [stock(org, sale, 2, { qty: 3 })])
      expect(await stockState(client, org)).toEqual({
        totals: [{ label: null, qty: "5.000" }],
        turnovers: [
          {
            label: null,
            month: "2026-01-01",
            receipt: "5.000",
            expense: "0.000",
          },
        ],
      })
      expect(await touched(client)).toEqual({
        [stockKey(sale)]: [await stockCode(client, { org })],
      })
      await client.query("DELETE FROM public.stock WHERE recorder_id = $1", [
        sale,
      ])
      expect(await stockState(client, org)).toEqual({
        totals: [],
        turnovers: [],
      })
    })
  })

  it("a zero row is removed from totals and, when both sides are zero, from turnovers", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      await insert(client, "stock", [
        stock(org, sale, 1, { label: "x", qty: 5 }),
        stock(org, sale, 2, { label: "x", qty: 5, movement_type: "Expense" }),
      ])
      // Залишок нульовий — рядка немає; оборот місяця — ні.
      expect(await stockState(client, org)).toEqual({
        totals: [],
        turnovers: [
          {
            label: "x",
            month: "2026-01-01",
            receipt: "5.000",
            expense: "5.000",
          },
        ],
      })
      await client.query("DELETE FROM public.stock WHERE recorder_id = $1", [
        sale,
      ])
      expect(await stockState(client, org)).toEqual({
        totals: [],
        turnovers: [],
      })
    })
  })

  it("the month is taken in the project time zone, not the session's", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      await client.query("SET LOCAL TimeZone = 'UTC'")
      const org = await organization(client)
      const sale = await recorder(client, org)
      // 23:30 UTC 31 січня — уже 1 лютого в поясі проєкту (Київ).
      await insert(client, "stock", [
        stock(org, sale, 1, { label: "x", period: "2026-01-31 23:30:00+00" }),
      ])
      expect((await stockState(client, org)).turnovers).toEqual([
        { label: "x", month: "2026-02-01", receipt: "1.000", expense: "0.000" },
      ])
      // Перевірка рахує місяць тим самим поясом проєкту.
      expect(await verify(client, "stock")).toEqual([])
    })
  })
})

// Кожна форма тіла виконується хоч раз: plpgsql резолвить імена й типи
// лише на першому виконанні, а `FIXED_BODY` знімає з тіл `plpgsql_check`.
describe("register totals: other key shapes", () => {
  it("an unscoped register keyed by dimensions, one of them a date", async () => {
    await withRollback(async (client) => {
      await deploy(client, unscopedRegistersK4(testProvider()))
      const { rows } = await client.query<{ id: string }>(
        "INSERT INTO public.sale (id, date, posted) VALUES (gen_random_uuid(), now(), true) RETURNING id"
      )
      const sale = rows[0]!.id
      const movement = (line: number, day: string, qty: number) => ({
        period: JAN,
        recorder_type: "sale",
        recorder_id: sale,
        line_number: line,
        movement_type: "Receipt",
        label: "x",
        day,
        qty,
      })
      // Текст дати залежить від `DateStyle` — код ні.
      await client.query("SET LOCAL DateStyle = 'SQL, DMY'")
      await insert(client, "stock", [
        movement(1, "2026-01-10", 2),
        movement(2, "infinity", 3),
      ])
      await client.query(
        "UPDATE public.stock SET qty = qty + 1 WHERE recorder_id = $1",
        [sale]
      )
      const written = (await touched(client))[stockKey(sale)]
      await client.query("SET LOCAL DateStyle = 'ISO, MDY'")
      const state = await client.query(
        `SELECT label, day::text, qty::text,
                public.stock_simetra_key_code(label, day) AS code
           FROM public.stock_totals ORDER BY day`
      )
      expect(
        state.rows.map(({ label, day, qty }) => ({ label, day, qty }))
      ).toEqual([
        { label: "x", day: "2026-01-10", qty: "3.000" },
        { label: "x", day: "infinity", qty: "4.000" },
      ])
      expect(written).toEqual(state.rows.map((r) => r.code).sort())
      await client.query("DELETE FROM public.stock WHERE recorder_id = $1", [
        sale,
      ])
      const left = await client.query(
        `SELECT (SELECT count(*) FROM public.stock_totals)::int AS totals,
                (SELECT count(*) FROM public.stock_turnovers_month)::int AS turnovers`
      )
      expect(left.rows).toEqual([{ totals: 0, turnovers: 0 }])
    })
  })

  it("an unscoped register without dimensions keeps one singleton row", async () => {
    await withRollback(async (client) => {
      await deploy(client, unscopedRegistersK4(testProvider()))
      const { rows } = await client.query<{ id: string }>(
        "INSERT INTO public.sale (id, date, posted) VALUES (gen_random_uuid(), now(), true) RETURNING id"
      )
      const sale = rows[0]!.id
      const cash = (line: number, type: string, qty: number) => ({
        period: JAN,
        recorder_type: "sale",
        recorder_id: sale,
        line_number: line,
        movement_type: type,
        qty,
      })
      const state = async () => ({
        totals: (
          await client.query(
            "SELECT singleton, qty::text FROM public.cash_totals"
          )
        ).rows,
        turnovers: (
          await client.query(
            `SELECT month::text, qty_receipt::text AS receipt, qty_expense::text AS expense
               FROM public.cash_turnovers_month`
          )
        ).rows,
      })
      await insert(client, "cash", [
        cash(1, "Receipt", 5),
        cash(2, "Expense", 2),
      ])
      expect(await state()).toEqual({
        totals: [{ singleton: true, qty: "3.000" }],
        turnovers: [
          { month: "2026-01-01", receipt: "5.000", expense: "2.000" },
        ],
      })
      expect(await touched(client)).toEqual({
        [`${CASH_ID}:sale:${sale}`]: [""],
      })
      await client.query(
        "UPDATE public.cash SET qty = 5 WHERE recorder_id = $1 AND line_number = 2",
        [sale]
      )
      expect(await state()).toEqual({
        totals: [],
        turnovers: [
          { month: "2026-01-01", receipt: "5.000", expense: "5.000" },
        ],
      })
      await client.query("DELETE FROM public.cash WHERE recorder_id = $1", [
        sale,
      ])
      expect(await state()).toEqual({ totals: [], turnovers: [] })
    })
  })

  it("a scoped register without dimensions is keyed by the carrier", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      await insert(client, "cash", [
        {
          org_id: org,
          period: JAN,
          recorder_type: "sale",
          recorder_id: sale,
          line_number: 1,
          movement_type: "Receipt",
          qty: 4,
        },
      ])
      const totals = async () =>
        (
          await client.query(
            "SELECT org_id, qty::text FROM public.cash_totals WHERE org_id = $1",
            [org]
          )
        ).rows
      expect(await totals()).toEqual([{ org_id: org, qty: "4.000" }])
      const code = await client.query<{ code: string }>(
        "SELECT public.cash_simetra_key_code($1::uuid) AS code",
        [org]
      )
      expect(await touched(client)).toEqual({
        [`${CASH_ID}:sale:${sale}`]: [code.rows[0]!.code],
      })
      await client.query("DELETE FROM public.cash WHERE recorder_id = $1", [
        sale,
      ])
      expect(await totals()).toEqual([])
    })
  })
})

/** Код ключа `Ledger` над значеннями в порядку колонок ключа; решта — `NULL`. */
async function ledgerCode(
  client: pg.Client,
  key: {
    org: string
    item?: string | null
    placeType?: string | null
    placeId?: string | null
    flag?: boolean | null
    token?: string | null
    count?: number | null
    colors?: string | null
    chunks?: string | null
  }
): Promise<string> {
  const { rows } = await client.query<{ code: string }>(
    `SELECT public.ledger_simetra_key_code($1::uuid, $2::uuid, $3::text, $4::uuid, $5::boolean, $6::uuid, $7::integer, $8::text[], $9::bytea[]) AS code`,
    [
      key.org,
      key.item ?? null,
      key.placeType ?? null,
      key.placeId ?? null,
      key.flag ?? null,
      key.token ?? null,
      key.count ?? null,
      key.colors ?? null,
      key.chunks ?? null,
    ]
  )
  return rows[0]!.code
}

describe("register totals: the other key types", () => {
  // DB: доказ — що рушій виконує тіло коду над цими типами, пише підсумки з
  // таким ключем і дає той самий код під іншими налаштуваннями сесії.
  it("Ledger: movements keep literal totals, the code ignores session settings and splits tricky pairs", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      const { rows: items } = await client.query<{ id: string }>(
        "INSERT INTO public.item (id, org_id) VALUES (gen_random_uuid(), $1), (gen_random_uuid(), $1) RETURNING id",
        [org]
      )
      const [item, other] = [items[0]!.id, items[1]!.id]
      const { rows: places } = await client.query<{ id: string }>(
        "INSERT INTO public.warehouse (id, org_id) VALUES (gen_random_uuid(), $1) RETURNING id",
        [org]
      )
      const warehouse = places[0]!.id
      const token = "00000000-0000-4000-8000-0000000000aa"
      const movement = (line: number, overrides: Row) => ({
        org_id: org,
        period: JAN,
        recorder_type: "sale",
        recorder_id: sale,
        line_number: line,
        movement_type: "Receipt",
        item: null,
        place_type: null,
        place_id: null,
        flag: null,
        token: null,
        count: null,
        colors: null,
        chunks: null,
        qty: 1,
        ...overrides,
      })
      await client.query(
        `SELECT set_config('${TOUCHED_KEYS_SETTING}', '', true)`
      )
      // Текстові форми `bytea` і чисел залежать від сесії — код ні.
      await client.query("SET LOCAL bytea_output = 'escape'")
      await client.query("SET LOCAL extra_float_digits = 0")
      await client.query("SET LOCAL DateStyle = 'SQL, DMY'")
      await insert(client, "ledger", [
        movement(1, {
          item,
          place_type: "warehouse",
          place_id: warehouse,
          flag: true,
          token,
          count: -7,
          colors: "{red,blue}",
          chunks: '{"\\\\x00ff","\\\\x"}',
          qty: 2,
        }),
        movement(2, {
          item,
          place_type: "warehouse",
          place_id: warehouse,
          flag: true,
          token,
          count: -7,
          colors: "{red,blue}",
          chunks: '{"\\\\x00ff","\\\\x"}',
          qty: 3,
        }),
        movement(3, { item: other, flag: false, colors: "{}", chunks: "{}" }),
      ])
      const written = (await touched(client))[`${LEDGER_ID}:sale:${sale}`]
      await client.query("SET LOCAL bytea_output = 'hex'")
      await client.query("SET LOCAL extra_float_digits = 1")
      await client.query("SET LOCAL DateStyle = 'ISO, MDY'")
      const state = await client.query(
        `SELECT item = $2 AS first, place_type, place_id = $3 AS warehouse,
                flag, token::text, count, colors::text, chunks::text, qty::text
           FROM public.ledger_totals WHERE org_id = $1 ORDER BY flag`,
        [org, item, warehouse]
      )
      expect(state.rows).toEqual([
        {
          first: false,
          place_type: null,
          warehouse: null,
          flag: false,
          token: null,
          count: null,
          colors: "{}",
          chunks: "{}",
          qty: "1.000",
        },
        {
          first: true,
          place_type: "warehouse",
          warehouse: true,
          flag: true,
          token,
          count: -7,
          colors: "{red,blue}",
          chunks: '{"\\\\x00ff","\\\\x"}',
          qty: "5.000",
        },
      ])
      const codes = await client.query<{ code: string }>(
        `SELECT public.ledger_simetra_key_code(org_id, item, place_type, place_id, flag, token, count, colors, chunks) AS code
           FROM public.ledger_totals WHERE org_id = $1`,
        [org]
      )
      expect(written).toEqual(codes.rows.map((r) => r.code).sort())
      // Пари, які наївна текстова форма злила б, — по одній на тип.
      const pairs: [
        Partial<Parameters<typeof ledgerCode>[1]>,
        Partial<Parameters<typeof ledgerCode>[1]>,
      ][] = [
        [{ item }, { item: null }],
        [
          { placeType: "item", placeId: item },
          { placeType: "warehouse", placeId: item },
        ],
        [{ placeType: "item" }, { placeType: null }],
        [{ flag: true }, { flag: false }],
        [{ flag: false }, { flag: null }],
        [{ token }, { token: null }],
        [{ count: 0 }, { count: null }],
        [{ count: -1 }, { count: 1 }],
        [{ colors: "{red,blue}" }, { colors: "{blue,red}" }],
        [{ colors: "{red,blue}" }, { colors: '{"red,blue"}' }],
        [{ colors: "{}" }, { colors: null }],
        [{ colors: "{NULL}" }, { colors: '{"NULL"}' }],
        [{ chunks: '{"\\\\x00","\\\\x01"}' }, { chunks: '{"\\\\x0001"}' }],
        [{ chunks: '{"\\\\x"}' }, { chunks: "{NULL}" }],
        [{ chunks: "{}" }, { chunks: null }],
      ]
      for (const [a, b] of pairs) {
        expect(
          await ledgerCode(client, { org, ...a }),
          JSON.stringify([a, b])
        ).not.toBe(await ledgerCode(client, { org, ...b }))
      }
    })
  })
})

describe("register totals: empty statements", () => {
  it("an UPDATE or DELETE that matches no rows writes nothing and keeps the touched keys", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      await insert(client, "stock", [
        stock(org, sale, 1, { label: "x", qty: 2 }),
      ])
      const before = {
        state: await stockState(client, org),
        touched: await touched(client),
      }
      const none = "00000000-0000-4000-8000-000000000000"
      await client.query(
        "UPDATE public.stock SET qty = 9 WHERE recorder_id = $1",
        [none]
      )
      await client.query("DELETE FROM public.stock WHERE recorder_id = $1", [
        none,
      ])
      expect({
        state: await stockState(client, org),
        touched: await touched(client),
      }).toEqual(before)
      expect(Object.keys(before.touched)).toHaveLength(1)
    })
  })
})

describe("register totals: touched keys", () => {
  it("DELETE and INSERT add each key to its recorder; a savepoint rollback takes its keys back", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const first = await recorder(client, org)
      const second = await recorder(client, org)
      await insert(client, "stock", [stock(org, first, 1, { label: "gone" })])
      // Засів теж пише множину; кейс міряє лише оператори нижче.
      await client.query(
        `SELECT set_config('${TOUCHED_KEYS_SETTING}', '', true)`
      )
      await client.query("DELETE FROM public.stock WHERE recorder_id = $1", [
        first,
      ])
      await insert(client, "stock", [
        stock(org, first, 1, { label: "idle", active: false }),
        stock(org, second, 1, { label: "kept" }),
      ])
      await insert(client, "sales", [
        {
          org_id: org,
          period: JAN,
          recorder_type: "sale",
          recorder_id: first,
          line_number: 1,
          label: "turnover",
          qty: 1,
        },
      ])
      const code = (label: string) => stockCode(client, { org, label })
      const before = {
        [stockKey(first)]: [await code("gone"), await code("idle")].sort(),
        [stockKey(second)]: [await code("kept")],
      }
      expect(await touched(client)).toEqual(before)
      await client.query("SAVEPOINT k4")
      await insert(client, "stock", [
        stock(org, second, 2, { label: "undone" }),
      ])
      await client.query("ROLLBACK TO SAVEPOINT k4")
      expect(await touched(client)).toEqual(before)
      await insert(client, "stock", [stock(org, second, 2, { label: "again" })])
      expect(await touched(client)).toEqual({
        ...before,
        [stockKey(second)]: [await code("again"), await code("kept")].sort(),
      })
    })
  })

  it("the key code does not depend on session settings", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      await client.query(
        `SELECT set_config('${TOUCHED_KEYS_SETTING}', '', true)`
      )
      await client.query("SET LOCAL TimeZone = 'America/New_York'")
      await client.query("SET LOCAL DateStyle = 'SQL, DMY'")
      await client.query("SET LOCAL bytea_output = 'escape'")
      await client.query("SET LOCAL extra_float_digits = 0")
      await insert(client, "stock", [
        stock(org, sale, 1, {
          at: "2026-03-01 10:00:00+00",
          blob: "\\x00ff",
          amount: "1.0",
        }),
      ])
      const written = (await touched(client))[stockKey(sale)]
      await client.query("SET LOCAL TimeZone = 'UTC'")
      await client.query("SET LOCAL DateStyle = 'ISO, MDY'")
      await client.query("SET LOCAL bytea_output = 'hex'")
      await client.query("SET LOCAL extra_float_digits = 1")
      const { rows } = await client.query<{ code: string }>(
        `SELECT public.stock_simetra_key_code(org_id, label, at, blob, amount, tags) AS code
           FROM public.stock_totals WHERE org_id = $1`,
        [org]
      )
      expect(written).toEqual([rows[0]!.code])
      // 1.0 і 1.00 під UNIQUE рівні — і код у них один.
      expect(await stockCode(client, { org, amount: "1.00" })).toBe(
        await stockCode(client, { org, amount: "1.0" })
      )
    })
  })

  it("the key code tells apart keys a naive text form would merge", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = "00000000-0000-4000-8000-000000000001"
      const keys = [
        { tags: "{NULL}" },
        { tags: '{"NULL"}' },
        { tags: '{"a,b"}' },
        { tags: "{a,b}" },
        { tags: "{}" },
        // Усі виміри NULL проти порожнього рядка.
        { tags: null },
        { label: "" },
        { label: "a',b" },
        { label: "a", amount: null },
        { label: "a'" },
        { label: "a\\" },
      ]
      const codes = await Promise.all(
        keys.map((k) => stockCode(client, { org, ...k }))
      )
      expect(new Set(codes).size).toBe(keys.length)
    })
  })
})

describe("register totals: scope roots", () => {
  it("a cascade from a root with movements, totals and turnovers passes and touches no keys", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      await insert(client, "stock", [stock(org, sale, 1, { label: "x" })])
      await client.query(
        `SELECT set_config('${TOUCHED_KEYS_SETTING}', '', true)`
      )
      await client.query("DELETE FROM public.organization WHERE id = $1", [org])
      const count = async (table: string) =>
        (
          await client.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM public.${table} WHERE org_id = $1`,
            [org]
          )
        ).rows[0]!.n
      expect([
        await count("stock"),
        await count("stock_totals"),
        await count("stock_turnovers_month"),
      ]).toEqual([0, 0, 0])
      expect(await touched(client)).toEqual({})
    })
  })

  // Зовнішній корінь завжди `restrict`: кроку 0 немає, тож власник не читає
  // таблицю ідентичності провайдера, на яку має лише `REFERENCES`.
  it("a movement of a register scoped by an external root is written", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const user = await signUp(client)
      const { rows } = await client.query<{ id: string }>(
        "INSERT INTO public.payout (id, user_id, date, posted) VALUES (gen_random_uuid(), $1, now(), true) RETURNING id",
        [user]
      )
      await insert(client, "wallet", [
        {
          user_id: user,
          period: JAN,
          recorder_type: "payout",
          recorder_id: rows[0]!.id,
          line_number: 1,
          movement_type: "Receipt",
          label: "x",
          qty: 2,
        },
      ])
      const totals = await client.query(
        "SELECT label, qty::text FROM public.wallet_totals WHERE user_id = $1",
        [user]
      )
      expect(totals.rows).toEqual([{ label: "x", qty: "2.000" }])
    })
  })
})

describe("register totals: key code shape", () => {
  it("array dimensions are one-dimensional from 1; NULL and empty pass", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      const write = (line: number, tags: string | null) =>
        attempt(
          client,
          `INSERT INTO public.stock (org_id, period, recorder_type, recorder_id, line_number, movement_type, tags, qty)
           VALUES ($1, now(), 'sale', $2, $3, 'Receipt', $4::text[], 1)`,
          [org, sale, line, tags]
        )
      expect([
        await write(1, "[0:1]={a,b}"),
        await write(2, "{{a},{b}}"),
        await write(3, null),
        await write(4, "{}"),
      ]).toEqual(["23514", "23514", "ok", "ok"])
      expect(
        await attempt(
          client,
          "INSERT INTO public.stock_totals (org_id, tags, qty) VALUES ($1, '[2:2]={a}', 0)",
          [org]
        )
      ).toBe("23514")
    })
  })

  it("the generator's builtins and text casts are immutable in this Postgres", async () => {
    await withRollback(async (client) => {
      const { rows } = await client.query<{
        signature: string
        volatility: string | null
      }>(
        `SELECT s AS signature, p.provolatile::text AS volatility
           FROM unnest($1::text[]) s
           LEFT JOIN pg_proc p ON p.oid = to_regprocedure(s)`,
        [KEY_CODE_BUILTINS.map((b) => b.signature)]
      )
      expect(rows.filter((r) => r.volatility !== "i")).toEqual([])
      // Приведення до `text`: функція приведення, а без неї — вивід типу.
      const casts = await client.query<{ type: string; volatility: string }>(
        `SELECT t AS type, p.provolatile::text AS volatility
           FROM unnest($1::text[]) t
           JOIN pg_type ty ON ty.oid = t::regtype
           LEFT JOIN pg_cast c ON c.castsource = ty.oid AND c.casttarget = 'text'::regtype
           JOIN pg_proc p ON p.oid = CASE WHEN c.castfunc IS NOT NULL AND c.castfunc <> 0 THEN c.castfunc ELSE ty.typoutput END`,
        [KEY_CODE_TEXT_CASTS]
      )
      expect(casts.rows.filter((r) => r.volatility !== "i")).toEqual([])
      expect(casts.rows).toHaveLength(KEY_CODE_TEXT_CASTS.length)
    })
  })

  it("narrowing by key code reads the code indexes, not the tables", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      await client.query(
        `INSERT INTO public.organization (id) SELECT gen_random_uuid() FROM generate_series(1, 200)`
      )
      // 200 тенантів по 100 ключів: без індексу коду звуження читало б усе.
      await client.query(
        `WITH o AS (SELECT id, row_number() OVER (ORDER BY id) AS n FROM public.organization),
              s AS (INSERT INTO public.sale (id, org_id, date, posted) SELECT gen_random_uuid(), id, now(), true FROM o RETURNING id, org_id)
         INSERT INTO public.stock (org_id, period, recorder_type, recorder_id, line_number, movement_type, label, qty)
         SELECT s.org_id, '2026-01-15 12:00:00+00', 'sale', s.id, g, 'Receipt', 'k' || g, 1
           FROM s, generate_series(1, 100) g`
      )
      await client.query(
        "ANALYZE public.stock, public.stock_totals, public.stock_turnovers_month"
      )
      const codes = (
        await client.query<{ code: string }>(
          `SELECT public.stock_simetra_key_code(org_id, label, at, blob, amount, tags) AS code
             FROM public.stock_totals LIMIT 3`
        )
      ).rows.map((r) => r.code)
      const code =
        "public.stock_simetra_key_code(org_id, (label)::character varying, at, blob, amount, tags)"
      for (const [table, extra] of [
        ["stock_totals", ""],
        ["stock_turnovers_month", ""],
        ["stock", " AND period <= '2026-02-01'"],
      ] as const) {
        const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
          `EXPLAIN (FORMAT JSON) SELECT * FROM public.${table} WHERE ${code} = ANY ($1::text[])${extra}`,
          [codes]
        )
        const nodes = planNodes(rows[0]!["QUERY PLAN"])
        expect(
          nodes.filter((n) => n.type === "Seq Scan"),
          table
        ).toEqual([])
        expect(
          nodes
            .flatMap((n) => n.arms)
            .some(
              (arm) =>
                arm.index.includes("simetra_key_code") &&
                arm.condition.includes("stock_simetra_key_code")
            ),
          table
        ).toBe(true)
      }
    })
  })
})

// Інваріанти 9 і 10 (перша частина): перевірка бачить кожен вид псування, а
// перерахунок лікує. DB, бо доказ — що рушій виконує тіла (plpgsql зв'язує
// імена лише на першому виконанні) і рахує групування за `NULLS NOT DISTINCT`.
describe("register totals: recalculate and verify", () => {
  it("verify reports each kind of corruption and recalculate heals it", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const org = await organization(client)
      const sale = await recorder(client, org)
      await insert(client, "stock", [
        stock(org, sale, 1, { label: "x", qty: 10 }),
        stock(org, sale, 2, { label: "x", qty: 3, movement_type: "Expense" }),
        stock(org, sale, 3, { qty: 2 }),
        stock(org, sale, 4, { label: "even", qty: 4 }),
        stock(org, sale, 5, {
          label: "even",
          qty: 4,
          movement_type: "Expense",
        }),
        stock(org, sale, 6, { label: "idle", qty: 7, active: false }),
        stock(org, sale, 7, { label: "x", period: "2026-02-10 12:00:00+00" }),
      ])
      const healthy = {
        totals: [
          { label: null, qty: "2.000" },
          { label: "x", qty: "8.000" },
        ],
        turnovers: [
          {
            label: null,
            month: "2026-01-01",
            receipt: "2.000",
            expense: "0.000",
          },
          {
            label: "even",
            month: "2026-01-01",
            receipt: "4.000",
            expense: "4.000",
          },
          {
            label: "x",
            month: "2026-01-01",
            receipt: "10.000",
            expense: "3.000",
          },
          {
            label: "x",
            month: "2026-02-01",
            receipt: "1.000",
            expense: "0.000",
          },
        ],
      }
      expect(await stockState(client, org)).toEqual(healthy)
      expect(await verify(client, "stock")).toEqual([])

      // Псування власником: змінений підсумок, змінений оборот, видалений
      // рядок ключа з NULL, зайвий рядок; зайвий нульовий рядок рівний
      // відсутньому (`docs/architecture/registers.md`) і розбіжністю не є.
      await client.query(
        "UPDATE public.stock_totals SET qty = 99 WHERE org_id = $1 AND label = 'x'",
        [org]
      )
      await client.query(
        "UPDATE public.stock_turnovers_month SET qty_expense = 1 WHERE org_id = $1 AND label = 'x' AND month = '2026-01-01'",
        [org]
      )
      await client.query(
        "DELETE FROM public.stock_totals WHERE org_id = $1 AND label IS NULL",
        [org]
      )
      await client.query(
        "DELETE FROM public.stock_turnovers_month WHERE org_id = $1 AND label IS NULL",
        [org]
      )
      await insert(client, "stock_totals", [
        { org_id: org, label: "ghost", qty: 5 },
        { org_id: org, label: "zero", qty: 0 },
      ])
      const key = (label: string | null) => ({
        org_id: org,
        label,
        at: null,
        blob: null,
        amount: null,
        tags: null,
      })
      const sorted = (rows: Divergence[]) =>
        [...rows].sort((a, b) =>
          `${a.part}:${String(a.key.label)}` <
          `${b.part}:${String(b.key.label)}`
            ? -1
            : 1
        )
      expect(sorted(await verify(client, "stock"))).toEqual([
        {
          part: "totals",
          key: key("ghost"),
          expected: null,
          actual: { qty: 5 },
        },
        { part: "totals", key: key(null), expected: { qty: 2 }, actual: null },
        {
          part: "totals",
          key: key("x"),
          expected: { qty: 8 },
          actual: { qty: 99 },
        },
        {
          part: "turnovers_month",
          key: { ...key(null), month: "2026-01-01" },
          expected: { qty_receipt: 2, qty_expense: 0 },
          actual: null,
        },
        {
          part: "turnovers_month",
          key: { ...key("x"), month: "2026-01-01" },
          expected: { qty_receipt: 10, qty_expense: 3 },
          actual: { qty_receipt: 10, qty_expense: 1 },
        },
      ])

      await client.query("SELECT public.stock_totals_recalculate()")
      expect(await verify(client, "stock")).toEqual([])
      // Літеральний стан, а не лише порожня перевірка: перерахунок і
      // перевірка рахують одним правилом, а нульових рядків перевірка не бачить.
      expect(await stockState(client, org)).toEqual(healthy)
      // Перебудований стан тригер веде далі.
      await client.query(
        "DELETE FROM public.stock WHERE recorder_id = $1 AND line_number = 3",
        [sale]
      )
      expect(await verify(client, "stock")).toEqual([])
    })
  })

  // Кожна форма тіла виконується хоч раз (`FIXED_BODY` знімає `plpgsql_check`):
  // похідні таблиці стерто, перевірка це бачить, перерахунок повертає рядки.
  it.each([
    ["scoped", registersK4, ["stock", "sales", "cash", "wallet"]],
    ["unscoped", unscopedRegistersK4, ["stock", "cash"]],
  ])(
    "%s: every register shape is verified and rebuilt",
    async (_, fixture, tables) => {
      await withRollback(async (client) => {
        await deploy(client, fixture(testProvider()))
        const scoped = tables.includes("sales")
        const org = scoped ? await organization(client) : undefined
        const sale = (
          await client.query<{ id: string }>(
            scoped
              ? "INSERT INTO public.sale (id, org_id, date, posted) VALUES (gen_random_uuid(), $1, now(), true) RETURNING id"
              : "INSERT INTO public.sale (id, date, posted) VALUES (gen_random_uuid(), now(), true) RETURNING id",
            scoped ? [org] : []
          )
        ).rows[0]!.id
        const user = scoped ? await signUp(client) : undefined
        const payout = scoped
          ? (
              await client.query<{ id: string }>(
                "INSERT INTO public.payout (id, user_id, date, posted) VALUES (gen_random_uuid(), $1, now(), true) RETURNING id",
                [user]
              )
            ).rows[0]!.id
          : undefined
        const derived = (table: string) =>
          table === "sales"
            ? ["sales_turnovers_month"]
            : [`${table}_totals`, `${table}_turnovers_month`]
        for (const table of tables) {
          const movement = (line: number, qty: number, type: string) => ({
            ...(table === "wallet"
              ? { user_id: user, recorder_type: "payout", recorder_id: payout }
              : {
                  ...(scoped ? { org_id: org } : {}),
                  recorder_type: "sale",
                  recorder_id: sale,
                }),
            period: JAN,
            line_number: line,
            qty,
            ...(table === "sales" ? {} : { movement_type: type }),
            ...(table === "cash" ? {} : { label: "x" }),
          })
          await insert(client, table, [
            movement(1, 5, "Receipt"),
            movement(2, 2, "Expense"),
          ])
        }
        const state = async () => {
          const result: Record<string, unknown[]> = {}
          for (const table of tables.flatMap(derived))
            result[table] = (
              await client.query(
                `SELECT to_jsonb(x) AS row FROM public.${table} x ORDER BY 1::text`
              )
            ).rows
          return result
        }
        const before = await state()
        for (const table of tables.flatMap(derived))
          expect(before[table], table).toHaveLength(1)
        for (const table of tables.flatMap(derived))
          await client.query(`DELETE FROM public.${table}`)
        for (const table of tables)
          expect(
            (await verify(client, table)).map((d) => [d.part, d.actual]),
            table
          ).toEqual(
            (table === "sales"
              ? ["turnovers_month"]
              : ["totals", "turnovers_month"]
            ).map((part) => [part, null])
          )
        for (const table of tables)
          await client.query(`SELECT public.${table}_totals_recalculate()`)
        for (const table of tables)
          expect(await verify(client, table), table).toEqual([])
        expect(await state()).toEqual(before)
      })
    }
  )

  // Інваріант 9: обслуговування й тригер — лише власнику; SQL застосунку не
  // кличе згенерованих функцій, що пишуть (спека прав §5.3).
  it("maintenance and trigger functions are not executable by the command and query roles", async () => {
    await withRollback(async (client) => {
      await deploy(client, registersK4(testProvider()))
      const roles = [
        ...Object.values(PROVIDER_API_ROLES[testProvider()]).filter(
          (r): r is string => r !== null
        ),
        PLATFORM_ROLES.command,
      ]
      const functions = ["stock", "sales"].flatMap((table) => [
        `public.${table}_totals_recalculate()`,
        `public.${table}_totals_verify()`,
        `public.${table}_simetra_totals()`,
      ])
      const { rows } = await client.query<{ role: string; fn: string }>(
        `SELECT r AS role, f AS fn FROM unnest($1::text[]) r, unnest($2::text[]) f
          WHERE has_function_privilege(r, f, 'EXECUTE')`,
        [roles, functions]
      )
      expect(roles.length).toBeGreaterThan(1)
      expect(rows).toEqual([])
    })
  })
})
