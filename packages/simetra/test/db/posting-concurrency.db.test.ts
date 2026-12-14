import pg from "pg"
import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
  type CommandContext,
} from "simetra/model"
import { REPORT_LINES_TABLE } from "../../src/compiler/__tests__/fixtures/posting-k3"
import {
  type Refusal,
  claimsFor,
  restoreOwnerRole,
  setLocalSetting,
  superuserClient,
  waitForLock,
} from "./connection"
import { POSTED, postingSession, refusalOf } from "./posting.support"
import { verify } from "./register-totals.support"

/**
 * Проведення й скасування проведення в паралельних сесіях (`docs/architecture/posting.md` «Ядра проведення»,
 * «Події й читання для контролю», «Порядок замків», «Інваріант реєстратора»; спека
 * документа §5.11): хто на чиєму замку чекає й чи ловить рушій
 * взаємне блокування. DB, бо доказ — граф очікувань (`pg_blocking_pids`),
 * якого немає на рівні тексту SQL; база тегована, бо сесіям потрібна
 * закомічена модель. Сесії викликають ядра й функції під `simetra_command` з
 * контекстом команди, не через T3 (T3 повторює `40P01`). Бар'єр — третя
 * сесія, що тримає рядки, на яких мають зустрітися дві перші; кейс звіряє
 * граф і лише тоді відпускає бар'єр. Усередині запиту рухів бар'єра немає:
 * запит виконується до слота. Кожен кейс бере власні виміри, тож закомічені
 * рядки інших кейсів його ключів не зачіпають.
 */

const session = postingSession("concurrency")
const { key } = session
const LOCK_TIMEOUT = 30_000
const KEYS = 3
const FEB = "2031-02-03T04:05:06+00:00"
// Другий документ К3-13 — в іншому місяці: єдиний спільний рядок лишається `totals` ключа
const MARCH = "2031-03-03T04:05:06+00:00"

let setup: pg.Client
let a: pg.Client
let b: pg.Client
let c: pg.Client
let observer: pg.Client
// Номери бекендів сесій: клієнт із запитом, що чекає, не відповість на `pg_backend_pid`
let pidA: number
let pidB: number
let pidC: number

beforeAll(async () => {
  ;({ tx: setup } = await session.setup())
  // `tx` — відкрита транзакція власника; тут вона лише автокомітний клієнт
  await setup.query("ROLLBACK")
  ;[a, b, c] = [
    await session.db.connect(),
    await session.db.connect(),
    await session.db.connect(),
  ]
  // Дев'ять секунд на замок: збій кейса дає `55P03`, а не мовчазне зависання
  for (const client of [a, b, c, setup])
    await client.query("SET lock_timeout = '9s'")
  ;[pidA, pidB, pidC] = [await pidOf(a), await pidOf(b), await pidOf(c)]
  // Суперкористувач — лише спостерігач: `pg_stat_activity` і `pg_locks`
  // чужих сесій власник бачить не повністю
  observer = await superuserClient(session.db.database)
}, 120_000)

afterAll(async () => {
  for (const client of [a, b, c])
    await client?.query("ROLLBACK").catch(() => undefined)
  for (const client of [a, b, c, observer]) await client?.end()
  await session.teardown()
}, 60_000)

const pidOf = async (client: pg.Client) =>
  (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
    .rows[0]!.pid

/** Результат оператора: `ok`, SQLSTATE чи повна відмова. */
const outcome = (pending: Promise<unknown>): Promise<string> =>
  pending.then(
    () => "ok",
    (error: unknown) => {
      if (!(error instanceof pg.DatabaseError)) throw error
      return error.code ?? ""
    }
  )
const refusal = (pending: Promise<unknown>): Promise<Refusal | "ok"> =>
  pending.then(
    () => "ok" as const,
    (error: unknown) => refusalOf(error)
  )

/** Хто кого чекає: `pg_blocking_pids` кожної з сесій. */
async function blockers(...pids: number[]): Promise<Record<number, number[]>> {
  const result: Record<number, number[]> = {}
  for (const pid of pids) {
    const { rows } = await observer.query<{ p: number[] }>(
      "SELECT pg_blocking_pids($1) AS p",
      [pid]
    )
    result[pid] = rows[0]!.p
  }
  return result
}

/** Шлях збою теж: жодна сесія не лишається на замку іншої після кейса. */
async function release(pending: Promise<unknown>[]): Promise<void> {
  for (const client of [c, a, b])
    await client.query("ROLLBACK").catch(() => undefined)
  for (const p of pending) await p.catch(() => undefined)
}

async function begin(client: pg.Client, user: string): Promise<void> {
  await client.query("BEGIN")
  await setLocalSetting(
    client,
    SESSION_CLAIMS_SETTING,
    JSON.stringify(claimsFor("user", key(user)))
  )
}

/** Оператор від ролі команд з контекстом дії над документом `id`. */
async function asCommand(
  client: pg.Client,
  action: string,
  id: string,
  sql: string,
  params: unknown[] = [id]
): Promise<void> {
  const context: CommandContext = { action, object: "task_report", root: id }
  await setLocalSetting(client, COMMAND_SETTING, JSON.stringify(context))
  await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
  await client.query(sql, params)
  await restoreOwnerRole(client)
  // Далі власник працює без контексту: з ним правки змісту були б командою
  await setLocalSetting(client, COMMAND_SETTING, "")
}

/**
 * Завершує транзакції сесій у порядку, в якому закінчуються їхні оператори:
 * сесія, що вже має результат, тримає замки, яких чекає друга, тож
 * `COMMIT` не можна відкладати до результату другої.
 */
async function settle(
  ...pairs: [pg.Client, Promise<string>][]
): Promise<string[]> {
  return Promise.all(
    pairs.map(async ([client, pending]) => {
      const result = await pending
      await client.query(result === "ok" ? "COMMIT" : "ROLLBACK")
      return result
    })
  )
}

const VERSION = "(SELECT version FROM public.task_report WHERE id = $1)"
const kernel = (
  client: pg.Client,
  fn: "post" | "unpost" | "reopen",
  id: string
) =>
  asCommand(
    client,
    fn === "post" ? "post" : "unpost",
    id,
    `SELECT public.task_report_${fn}($1::uuid, ${VERSION})`
  )

/** Закомічені тенантні виміри, за порядком ключа: `n` значень за зростанням. */
async function regions(n: number, org = key("A")): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID()).sort()
  for (const id of ids)
    await setup.query(
      "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
      [id, org]
    )
  return ids
}

/** Закомічений звіт: рядки `lines` у порядку номерів; `posted` — проведений. */
async function report(
  lines: { spent: string; region: string | null }[],
  options: { org?: string; date?: string; posted?: boolean } = {}
): Promise<string> {
  const org = options.org ?? key("A")
  const id = randomUUID()
  await setup.query(
    "INSERT INTO public.task_report (id, org_id, date) VALUES ($1, $2, $3)",
    [id, org, options.date ?? FEB]
  )
  for (const [i, line] of lines.entries())
    await setup.query(
      `INSERT INTO public.${REPORT_LINES_TABLE} (id, org_id, parent_id, line_number, spent, region_id) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)`,
      [org, id, i + 1, line.spent, line.region]
    )
  if (options.posted === true) {
    await begin(a, "c")
    await kernel(a, "post", id)
    await a.query("COMMIT")
  }
  return id
}

describe("saving rows of a document that is being posted (К3-10)", () => {
  it.each([
    [
      "UPDATE of a section row",
      (id: string, line: string) =>
        [
          `UPDATE public.${REPORT_LINES_TABLE} SET spent = 5 WHERE id = $1`,
          [line],
        ] as const,
    ],
    [
      "DELETE of a section row",
      (id: string, line: string) =>
        [
          `DELETE FROM public.${REPORT_LINES_TABLE} WHERE id = $1`,
          [line],
        ] as const,
    ],
    [
      "INSERT of a section row",
      (id: string) =>
        [
          `INSERT INTO public.${REPORT_LINES_TABLE} (id, org_id, parent_id, line_number, spent) VALUES (gen_random_uuid(), $2, $1, 9, 1)`,
          [id, key("A")],
        ] as const,
    ],
  ])(
    "%s waits for the parallel post and is refused as posted",
    async (_, statement) => {
      const id = await report([{ spent: "1", region: null }])
      const { rows } = await setup.query<{ id: string }>(
        `SELECT id FROM public.${REPORT_LINES_TABLE} WHERE parent_id = $1`,
        [id]
      )
      const [sql, params] = statement(id, rows[0]!.id)
      const pending: Promise<unknown>[] = []
      try {
        await begin(a, "w")
        await kernel(a, "post", id)
        await b.query("BEGIN")
        const write = refusal(b.query(sql, [...params]))
        pending.push(write)
        await waitForLock(observer, pidB)
        const graph = await blockers(pidB)
        await a.query("COMMIT")
        expect({ graph, result: await write }).toEqual({
          graph: { [pidB]: [pidA] },
          result: POSTED,
        })
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )
})

describe("a movement beside an unposting document (К3-28)", () => {
  // Рух із ключем поза рухами документа не ділить із `unpost` замка ключа:
  // лише відкладений FK на `(id, posted)` не пускає його до проведеної
  // шапки, яку `unpost` скидає
  it.each([
    ["READ COMMITTED", "BEGIN", "23503"],
    ["REPEATABLE READ", "BEGIN ISOLATION LEVEL REPEATABLE READ", "40001"],
  ])(
    "%s: the movement does not survive the unposted header",
    async (_, start, code) => {
      const [kept, foreign] = await regions(2)
      const id = await report([{ spent: "1", region: kept! }], {
        posted: true,
      })
      const pending: Promise<unknown>[] = []
      try {
        await a.query(start)
        await a.query(
          `INSERT INTO public.task_hours (org_id, period, recorder_type, recorder_id, line_number, movement_type, region_id, hours) VALUES ($1, $2, 'task_report', $3, 9, 'Receipt', $4, 3)`,
          [key("A"), FEB, id, foreign]
        )
        await begin(b, "c")
        await kernel(b, "unpost", id)
        const commit = outcome(a.query("COMMIT"))
        pending.push(commit)
        await waitForLock(observer, pidA)
        const graph = await blockers(pidA)
        await b.query("COMMIT")
        expect({ graph, commit: await commit }).toEqual({
          graph: { [pidA]: [pidB] },
          commit: code,
        })
        const left = await setup.query(
          "SELECT count(*)::int AS n FROM public.task_hours WHERE recorder_id = $1",
          [id]
        )
        expect(left.rows[0]).toEqual({ n: 0 })
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )
})

describe("the key of a movement is locked until COMMIT (К3-13)", () => {
  // Ключ без рядка підсумків: нульова дельта теж бере замок, тож друге
  // проведення того самого ключа чекає. Вимір `NULL` — окремий випадок
  // арбітра, що має збігтися з рядком, який оновлює тригер
  it.each([
    ["a fresh dimension", false],
    ["a NULL dimension of a tenant without movements", true],
  ])(
    "post over %s waits for the parallel zero-delta writer",
    async (_, isNull) => {
      const org = isNull ? key("A2") : key("A")
      const [k] = isNull ? [null] : await regions(1)
      const zero = await report([{ spent: "0", region: k! }], { org })
      const next = await report([{ spent: "1", region: k! }], {
        org,
        date: MARCH,
      })
      const pending: Promise<unknown>[] = []
      try {
        await begin(a, "c")
        await kernel(a, "post", zero)
        await begin(b, "c")
        const write = outcome(kernel(b, "post", next))
        pending.push(write)
        await waitForLock(observer, pidB)
        const graph = await blockers(pidB)
        await a.query("COMMIT")
        expect({ graph, write: await write }).toEqual({
          graph: { [pidB]: [pidA] },
          write: "ok",
        })
        await b.query("COMMIT")
        expect(await verify(setup, "task_hours")).toEqual([])
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )

  it(
    "unpost of a zero-delta movement locks its key too",
    async () => {
      const [k] = await regions(1)
      const zero = await report([{ spent: "0", region: k! }], { posted: true })
      const next = await report([{ spent: "1", region: k! }], {
        date: MARCH,
      })
      const pending: Promise<unknown>[] = []
      try {
        await begin(a, "c")
        await kernel(a, "unpost", zero)
        await begin(b, "c")
        const write = outcome(kernel(b, "post", next))
        pending.push(write)
        await waitForLock(observer, pidB)
        const graph = await blockers(pidB)
        await a.query("COMMIT")
        expect({ graph, write: await write }).toEqual({
          graph: { [pidB]: [pidA] },
          write: "ok",
        })
        await b.query("COMMIT")
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )
})

describe("post and unpost of two documents over shared keys (К3-36)", () => {
  it(
    "the totals are the sum of the movements after both, and the locks follow the key order",
    async () => {
      // Заміряно: на цих розмірах планувальник групує через `Sort` і
      // `GroupAggregate`, тож план без сортування не відтворюється, а
      // названа мутація «upsert без `ORDER BY`» ловиться юніт-тестом
      // `posting-upsert-order`; тут — поведінка: граф очікувань і підсумки
      const keys = await regions(KEYS)
      const middle = keys[Math.floor(KEYS / 2)]!
      const line = (region: string, spent: string) => ({ spent, region })
      // `unpost` видаляє рухи в порядку рядків (за зростанням ключа), `post`
      // пише їх у зворотному: без сортування ключів сесії зустрілися б навхрест
      const posted = await report(
        keys.map((k, i) => line(k, String(i + 1))),
        { posted: true }
      )
      const draft = await report(
        keys.map((k, i) => line(k, String(i + 2))).reverse()
      )
      const pending: Promise<unknown>[] = []
      try {
        // Бар'єр: рядок оборотів середнього ключа
        await c.query("BEGIN")
        await c.query(
          "SELECT 1 FROM public.task_hours_turnovers_month WHERE region_id = $1 FOR UPDATE",
          [middle]
        )
        await begin(a, "c")
        const unpost = outcome(kernel(a, "unpost", posted))
        pending.push(unpost)
        await waitForLock(observer, pidA)
        await begin(b, "c")
        const post = outcome(kernel(b, "post", draft))
        pending.push(post)
        await waitForLock(observer, pidB)
        const graph = await blockers(pidA, pidB)
        await c.query("COMMIT")
        const [unpostResult, postResult] = await settle([a, unpost], [b, post])
        const results = { unpost: unpostResult, post: postResult }
        expect({
          graph,
          results,
          divergences: await verify(setup, "task_hours"),
        }).toEqual({
          // `unpost` чекає бар'єр, `post` — `unpost`: чергу веде порядок ключів
          graph: {
            [pidA]: [pidC],
            [pidB]: [pidA],
          },
          results: { unpost: "ok", post: "ok" },
          divergences: [],
        })
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )
})

describe("reposting two documents with swapped keys (К3-39)", () => {
  it(
    "finishes without a deadlock: the pre-locks take the keys in one order",
    async () => {
      const [x, y] = await regions(2)
      // Документ A: ключ x у січні -> ключ y у лютому; документ B навпаки
      const JAN = "2031-01-10T04:05:06+00:00"
      const docA = await report([{ spent: "1", region: x! }], {
        date: JAN,
        posted: true,
      })
      const docB = await report([{ spent: "2", region: y! }], {
        date: JAN,
        posted: true,
      })
      const pending: Promise<unknown>[] = []
      try {
        // Бар'єр: рядки оборотів нових (ключ, місяць) обох документів
        await c.query("BEGIN")
        for (const region of [y, x])
          await c.query(
            "INSERT INTO public.task_hours_turnovers_month (org_id, region_id, month) VALUES ($1, $2, '2031-02-01')",
            [key("A"), region]
          )
        const repost = async (
          client: pg.Client,
          id: string,
          region: string
        ): Promise<void> => {
          await begin(client, "c")
          await kernel(client, "reopen", id)
          await client.query(
            `UPDATE public.${REPORT_LINES_TABLE} SET region_id = $2 WHERE parent_id = $1`,
            [id, region]
          )
          await client.query(
            "UPDATE public.task_report SET date = $2 WHERE id = $1",
            [id, FEB]
          )
        }
        await repost(a, docA, y!)
        await repost(b, docB, x!)
        const writeA = outcome(kernel(a, "post", docA))
        pending.push(writeA)
        await waitForLock(observer, pidA)
        const writeB = outcome(kernel(b, "post", docB))
        pending.push(writeB)
        await waitForLock(observer, pidB)
        const graph = await blockers(pidA, pidB)
        await c.query("ROLLBACK")
        const [resultA, resultB] = await settle([a, writeA], [b, writeB])
        const results = { a: resultA, b: resultB }
        expect({
          graph,
          results,
          divergences: await verify(setup, "task_hours"),
        }).toEqual({
          graph: {
            [pidA]: [pidC],
            [pidB]: [pidC],
          },
          results: { a: "ok", b: "ok" },
          divergences: [],
        })
      } finally {
        await release(pending)
      }
    },
    LOCK_TIMEOUT
  )
})
