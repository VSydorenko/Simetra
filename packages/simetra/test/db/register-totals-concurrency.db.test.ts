import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  STOCK_ID,
  registersK4,
} from "../../src/compiler/__tests__/fixtures/registers-k4"
import { superuserClient, waitForLock } from "./connection"
import { testProvider } from "./profile"
import {
  JAN,
  type Row,
  deploy,
  insert,
  organization,
  recorder,
  stock,
  touched,
  verify,
} from "./register-totals.support"
import { taggedModelDatabase } from "./tagged-model-database"

/**
 * Тригер підсумків і перерахунок у паралельних сесіях
 * (`docs/architecture/registers.md` «Тригер підсумків», «Перерахунок і
 * перевірка»: інваріант замків, порядок upsert, перерахунок). DB, бо доказ —
 * хто на чиєму замку чекає й чи ловить рушій взаємне блокування; база тегована:
 * двом сесіям потрібна закомічена модель, а спільну базу тестів комітом
 * засмічувати не можна. Рухи пише власник напряму. Кожен тест бере свою
 * організацію: закомічені рядки інших тестів його ключів не зачіпають.
 */

const db = taggedModelDatabase("totals")
const FEB = "2026-02-15 12:00:00+00"
const LOCK_TIMEOUT = 30_000

let setup: pg.Client
let a: pg.Client
let b: pg.Client
let c: pg.Client
let observer: pg.Client

beforeAll(async () => {
  await db.create()
  setup = await db.connect()
  await setup.query("BEGIN")
  await deploy(setup, registersK4(testProvider()))
  await setup.query("COMMIT")
  ;[a, b, c] = [await db.connect(), await db.connect(), await db.connect()]
  // Суперкористувач — лише спостерігач: `pg_stat_activity` і `pg_locks`
  // чужих сесій власник бачить не повністю.
  observer = await superuserClient(db.database)
}, 120_000)

afterAll(async () => {
  for (const client of [setup, a, b, c]) {
    await client?.query("ROLLBACK").catch(() => undefined)
    await client?.end()
  }
  await observer?.end()
  await db.drop()
}, 60_000)

const pidOf = async (client: pg.Client) =>
  (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
    .rows[0]!.pid

/** Результат оператора: `ok` чи SQLSTATE відмови Postgres. */
const outcome = (pending: Promise<unknown>): Promise<string> =>
  pending.then(
    () => "ok",
    (error: unknown) => {
      if (!(error instanceof pg.DatabaseError)) throw error
      return error.code ?? ""
    }
  )

/** Закомічена організація з рухами `rows` (організація → рядки) таблиці `table`. */
async function committedOrganization(
  table?: string,
  rows?: (org: string, sale: string) => Row[]
): Promise<string> {
  await setup.query("BEGIN")
  const org = await organization(setup)
  if (table !== undefined && rows !== undefined)
    await insert(setup, table, rows(org, await recorder(setup, org)))
  await setup.query("COMMIT")
  return org
}

/** Транзакція сесії з власним реєстратором організації `org`. */
async function begin(client: pg.Client, org: string): Promise<string> {
  await client.query("BEGIN")
  return recorder(client, org)
}

/** Невидані замки сесії `pid`: вид, режим і чи це таблиця `movements`. */
async function awaitedLocks(pid: number, movements: string) {
  const { rows } = await observer.query(
    `SELECT locktype, mode, relation = $2::regclass AS movements
       FROM pg_locks WHERE pid = $1 AND NOT granted`,
    [pid, movements]
  )
  return rows
}

/**
 * Шлях збою теж: жодна сесія не лишається на замку іншої після тесту.
 * Порядок — від тримача до тих, хто чекає (C → A → B): `ROLLBACK` сесії
 * стає в чергу за її незавершеним оператором.
 */
async function release(pending: Promise<unknown>[]): Promise<void> {
  for (const client of [c, a, b])
    await client.query("ROLLBACK").catch(() => undefined)
  for (const p of pending) await p.catch(() => undefined)
}

describe("register totals: concurrent sessions", () => {
  it("the touched keys do not outlive the transaction (commit, rollback)", async () => {
    const org = await committedOrganization()
    try {
      const sale = await begin(a, org)
      await insert(a, "stock", [stock(org, sale, 1, { label: "x" })])
      expect(Object.keys(await touched(a))).toEqual([
        `${STOCK_ID}:sale:${sale}`,
      ])
      await a.query("COMMIT")
      await a.query("BEGIN")
      expect(await touched(a)).toEqual({})
      await a.query("ROLLBACK")

      const again = await begin(a, org)
      await insert(a, "stock", [stock(org, again, 1, { label: "x" })])
      expect(Object.keys(await touched(a))).toEqual([
        `${STOCK_ID}:sale:${again}`,
      ])
      await a.query("ROLLBACK")
      await a.query("BEGIN")
      expect(await touched(a)).toEqual({})
      await a.query("ROLLBACK")
    } finally {
      await release([])
    }
  })

  // Рух B — в іншому місяці, ніж рух A, у регістрі залишків: інакше B чекав
  // би на рядок оборотів, і замок рядка `totals` лишився б неперевіреним.
  it.each([
    {
      variant: "a balance register, the key has a totals row",
      table: "stock",
      seed: (org: string, sale: string) => [
        stock(org, sale, 1, { label: "k", qty: 5 }),
      ],
      held: (org: string, sale: string) =>
        stock(org, sale, 1, { label: "k", qty: 0 }),
      waiting: (org: string, sale: string) =>
        stock(org, sale, 1, { label: "k", period: FEB }),
    },
    {
      variant: "a balance register, the key has no totals row",
      table: "stock",
      seed: undefined,
      held: (org: string, sale: string) =>
        stock(org, sale, 1, { label: "k", qty: 0 }),
      waiting: (org: string, sale: string) =>
        stock(org, sale, 1, { label: "k", period: FEB }),
    },
    {
      variant: "a turnover register",
      table: "sales",
      seed: undefined,
      held: (org: string, sale: string) => sales(org, sale, 0),
      waiting: (org: string, sale: string) => sales(org, sale, 1),
    },
  ])(
    "$variant: a zero-delta movement locks its key until COMMIT",
    async ({ table, seed, held, waiting }) => {
      const org = await committedOrganization(table, seed)
      const pending: Promise<unknown>[] = []
      try {
        const saleA = await begin(a, org)
        await insert(a, table, [held(org, saleA)])
        const saleB = await begin(b, org)
        const pid = await pidOf(b)

        await b.query("SAVEPOINT timeout")
        await b.query("SET LOCAL lock_timeout = '100ms'")
        const timedOut = await outcome(insert(b, table, [waiting(org, saleB)]))
        await b.query("ROLLBACK TO SAVEPOINT timeout")

        const write = outcome(insert(b, table, [waiting(org, saleB)]))
        pending.push(write)
        await waitForLock(observer, pid)
        await a.query("COMMIT")
        expect({ timedOut, write: await write }).toEqual({
          timedOut: "55P03",
          write: "ok",
        })
        await b.query("COMMIT")
        expect(await verify(setup, table)).toEqual([])
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )

  it(
    "upserts in key order: two statements over shared keys finish without a deadlock",
    async () => {
      // Ключі K1 < K2 < K3 за порядком сортування ключа (організація та сама).
      const org = await committedOrganization()
      const key = (sale: string, line: number, label: string) =>
        stock(org, sale, line, { label })
      const pending: Promise<unknown>[] = []
      try {
        const saleC = await begin(c, org)
        await insert(c, "stock", [key(saleC, 1, "k3")])

        const [pidA, pidB, pidC] = [
          await pidOf(a),
          await pidOf(b),
          await pidOf(c),
        ]
        const saleA = await begin(a, org)
        const writeA = outcome(
          insert(a, "stock", [
            key(saleA, 1, "k1"),
            key(saleA, 2, "k3"),
            key(saleA, 3, "k2"),
          ])
        )
        pending.push(writeA)
        await waitForLock(observer, pidA)
        const saleB = await begin(b, org)
        const writeB = outcome(
          insert(b, "stock", [key(saleB, 1, "k2"), key(saleB, 2, "k1")])
        )
        pending.push(writeB)
        await waitForLock(observer, pidB)
        const blockers = await observer.query<{ a: number[]; b: number[] }>(
          "SELECT pg_blocking_pids($1) AS a, pg_blocking_pids($2) AS b",
          [pidA, pidB]
        )
        expect(blockers.rows[0]).toEqual({ a: [pidC], b: [pidA] })

        await c.query("COMMIT")
        const resultA = await writeA
        await a.query(resultA === "ok" ? "COMMIT" : "ROLLBACK")
        const resultB = await writeB
        await b.query(resultB === "ok" ? "COMMIT" : "ROLLBACK")
        expect({ a: resultA, b: resultB }).toEqual({ a: "ok", b: "ok" })
        expect(await verify(setup, "stock")).toEqual([])
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )

  it(
    "recalculate holds a writer of movements until its COMMIT",
    async () => {
      const org = await committedOrganization("stock", (o, sale) => [
        stock(o, sale, 1, { label: "x", qty: 5 }),
      ])
      const pending: Promise<unknown>[] = []
      try {
        await a.query("BEGIN")
        await a.query("SELECT public.stock_totals_recalculate()")
        // Ключ B — нового мітки: ні в `totals`, ні в оборотах його немає,
        // тож чекати B може лише на замок таблиці рухів.
        const saleB = await begin(b, org)
        const pid = await pidOf(b)
        const write = outcome(
          insert(b, "stock", [stock(org, saleB, 1, { label: "fresh" })])
        )
        pending.push(write)
        await waitForLock(observer, pid)
        const locks = await awaitedLocks(pid, "public.stock")
        await a.query("COMMIT")
        expect({ locks, write: await write }).toEqual({
          locks: [
            { locktype: "relation", mode: "RowExclusiveLock", movements: true },
          ],
          write: "ok",
        })
        await b.query("COMMIT")
        expect(await verify(setup, "stock")).toEqual([])
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )

  it(
    "a second recalculate waits for the first and completes",
    async () => {
      // Закомічені ненульові рухи: перебудова вставляє рядки, тож другий
      // перерахунок без серіалізації зіткнувся б із ними (`23505`).
      await committedOrganization("stock", (o, sale) => [
        stock(o, sale, 1, { label: "x", qty: 5 }),
        stock(o, sale, 2, { label: "y", qty: 2, period: FEB }),
      ])
      const pending: Promise<unknown>[] = []
      try {
        await a.query("BEGIN")
        await a.query("SELECT public.stock_totals_recalculate()")
        await b.query("BEGIN")
        const pid = await pidOf(b)
        const second = outcome(
          b.query("SELECT public.stock_totals_recalculate()")
        )
        pending.push(second)
        await waitForLock(observer, pid)
        const locks = await awaitedLocks(pid, "public.stock")
        await a.query("COMMIT")
        expect({ locks, second: await second }).toEqual({
          locks: [
            {
              locktype: "relation",
              mode: "ShareRowExclusiveLock",
              movements: true,
            },
          ],
          second: "ok",
        })
        await b.query("COMMIT")
        expect(await verify(setup, "stock")).toEqual([])
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )
})

/** Рух оборотного `Sales` ключа `k` у січні з кількістю `qty`. */
function sales(org: string, sale: string, qty: number): Row {
  return {
    org_id: org,
    period: JAN,
    recorder_type: "sale",
    recorder_id: sale,
    line_number: 1,
    active: true,
    label: "k",
    qty,
  }
}
