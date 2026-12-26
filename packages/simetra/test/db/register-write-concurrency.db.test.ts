import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  COMMAND_SETTING,
  PLATFORM_ROLES,
  SESSION_CLAIMS_SETTING,
} from "simetra/model"
import {
  REGION_DIMENSION_ID,
  SUBJECT_PRICE_TABLE as TABLE,
} from "../../src/compiler/__tests__/fixtures/rights"
import {
  claimsFor,
  restoreOwnerRole,
  setLocalSetting,
  superuserClient,
  waitForLock,
} from "./connection"
import {
  GLOBAL_BANNER_TABLE,
  kernelCall,
  registerWriteModel,
  seedRegisterWrite,
  type WriteCall,
} from "./register-write.support"
import {
  deploy,
  inMaintenance,
  insert,
  orgDeltaRow,
  type Delta,
  type Seed,
} from "./rights-seed"
import { taggedModelDatabase } from "./tagged-model-database"

/**
 * Ядро `<регістр>_write` у паралельних сесіях (спека запису регістра §5.4
 * «Паралельна зміна»). DB, бо доказ — хто на чиєму замку чекає і що бачить
 * оператор після чужого `COMMIT`; база тегована, бо двом сесіям потрібна
 * закомічена модель. Ядро саме не повторює: повтор команди за `40001` і
 * `40P01`, який робить оболонка, тут веде `command`. Кожен тест бере свій день,
 * тож закомічені записи інших його не зачіпають.
 */

const db = taggedModelDatabase("register_write")
/** Спроб у команди стільки, скільки в оболонки за замовчуванням. */
const ATTEMPTS = 3

let setup: pg.Client
let observer: pg.Client
let sessions: pg.Client[]
let pids: number[]
let ids: Seed

beforeAll(async () => {
  await db.create()
  setup = await db.connect()
  await setup.query("BEGIN")
  await deploy(setup, await registerWriteModel("plain"))
  ids = await seedRegisterWrite(setup)
  await setup.query("COMMIT")
  sessions = []
  pids = []
  for (let i = 0; i < 4; i++) {
    const client = await db.connect()
    sessions.push(client)
    const { rows } = await client.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid"
    )
    pids.push(rows[0]!.pid)
  }
  // Суперкористувач — лише спостерігач: чужих сесій власник цілком не бачить.
  observer = await superuserClient(db.database)
}, 120_000)

afterAll(async () => {
  for (const client of [...(sessions ?? []), setup]) {
    await client?.query("ROLLBACK").catch(() => undefined)
    await client?.end()
  }
  await observer?.end()
  await db.drop()
}, 60_000)

type Outcome = "done" | string

/** Виклик ядра у відкритій транзакції сесії, без `COMMIT`. */
async function call(
  client: pg.Client,
  user: string,
  write: WriteCall
): Promise<Outcome> {
  const { context, sql, params } = kernelCall(write)
  await setLocalSetting(
    client,
    SESSION_CLAIMS_SETTING,
    JSON.stringify(claimsFor("user", ids[user]!))
  )
  await setLocalSetting(client, COMMAND_SETTING, JSON.stringify(context))
  await client.query(`SET LOCAL ROLE ${PLATFORM_ROLES.command}`)
  try {
    await client.query(sql, params)
    await restoreOwnerRole(client)
    return "done"
  } catch (error) {
    if (!(error instanceof pg.DatabaseError)) throw error
    return [error.code, error.message, error.detail]
      .filter((x) => x !== undefined)
      .join(" ")
  }
}

const RACE = "40001 register-write.race"
const SKIPPED = "42501 command.forbidden skipped"
const NO_RIGHT = "42501 command.forbidden no-right"
const CONFLICT = "P0001 command.conflict fields"
const ISOLATION = "0A000 register-write.isolation"

/** Команда з повтором оболонки: результати спроб, остання — кінцева. */
async function command(
  client: pg.Client,
  user: string,
  write: WriteCall
): Promise<Outcome[]> {
  const outcomes: Outcome[] = []
  while (outcomes.length < ATTEMPTS) {
    await client.query("BEGIN")
    const outcome = await call(client, user, write)
    outcomes.push(outcome)
    await client.query(outcome === "done" ? "COMMIT" : "ROLLBACK")
    if (!/^40(001|P01) /.test(outcome)) break
  }
  return outcomes
}

let next = 0
/** Новий день тесту: період і умова за ним. */
const newDay = () => {
  const day = new Date(Date.UTC(2031, 0, 1 + next++, 12)).toISOString()
  return { period: day }
}

type Fields = Record<string, unknown>
const STORED = `date_trunc('day', $1::timestamptz, 'Europe/Kyiv')`
/** Закомічений запис дня; повертає значення поля `comment` і ціни за регіоном. */
async function seed(period: string, ...records: Fields[]) {
  for (const record of records) {
    const columns = Object.keys(record)
    await setup.query(
      `INSERT INTO public.${TABLE} (org_id, period, ${columns.join(", ")}) VALUES ($2, ${STORED}, ${columns.map((_, i) => `$${i + 3}`).join(", ")})`,
      [period, ids.A, ...Object.values(record)]
    )
  }
}
async function stored(period: string): Promise<string[]> {
  const { rows } = await setup.query<{
    r: string | null
    p: string
    c: string
  }>(
    `SELECT s.region_id AS r, s.price::text AS p, s.comment AS c FROM public.${TABLE} s WHERE s.period = ${STORED}`,
    [period]
  )
  return rows
    .map(({ r, p, c }) => {
      const region = r === ids.r1 ? "r1" : r === ids.r2 ? "r2" : "-"
      return `${region} ${p} ${c}`
    })
    .sort()
}

const merge = (
  period: string,
  records: Fields[],
  expected?: Fields[]
): WriteCall => ({
  filter: { org_id: ids.A, period },
  records,
  expected,
  mode: "merge",
})
const replace = (
  period: string,
  records: Fields[],
  expected?: Fields[]
): WriteCall => ({ ...merge(period, records, expected), mode: "replace" })

/**
 * Сесія 0 тримає `before` незакоміченим, сесія 1 виконує команду й чекає на
 * замок, тоді сесія 0 комітить. `lock` — таблиця, на замку якої команда
 * мусить чекати, чи вид замка без таблиці.
 */
async function behind(
  before: (client: pg.Client) => Promise<unknown>,
  user: string,
  write: WriteCall,
  lock?: string
): Promise<Outcome[]> {
  const [first, second] = sessions as [pg.Client, pg.Client]
  await first.query("BEGIN")
  let pending: Promise<Outcome[]> | undefined
  try {
    await before(first)
    pending = command(second, user, write)
    // Команда, що не чекає, теж кінець: про неї скаже вміст бази.
    await Promise.race([waitForLock(observer, pids[1]!), pending])
    if (lock !== undefined) {
      const { rows } = await observer.query(
        "SELECT coalesce(l.relation::regclass::text, l.locktype) AS name FROM pg_locks l WHERE l.pid = $1 AND NOT l.granted",
        [pids[1]]
      )
      expect(rows).toEqual([{ name: lock }])
    }
    await first.query("COMMIT")
    return await pending
  } finally {
    await first.query("ROLLBACK")
    await pending?.catch(() => undefined)
  }
}

/** Чужа зміна запису r1 дня від власника. */
const foreign =
  (period: string, set: string) =>
  (client: pg.Client): Promise<unknown> =>
    client.query(
      `UPDATE public.${TABLE} SET ${set} WHERE region_id = '${ids.r1}' AND period = date_trunc('day', '${period}'::timestamptz, 'Europe/Kyiv')`
    )
const vanish = (period: string) => (client: pg.Client) =>
  client.query(
    `DELETE FROM public.${TABLE} WHERE region_id = '${ids.r1}' AND period = date_trunc('day', '${period}'::timestamptz, 'Europe/Kyiv')`
  )

/**
 * Зупиняє команду між читанням набору й першим DML: перевірка посилань читає
 * `region`, а сесія 0 тримає його таблицю. Чого саме чекають, звіряє
 * `between`: чекання самого DML на рядок нічого тут не довело б.
 */
const parked =
  (before: (client: pg.Client) => Promise<unknown>) =>
  async (client: pg.Client) => {
    await before(client)
    await restoreOwnerRole(client)
    await client.query("LOCK TABLE public.region IN ACCESS EXCLUSIVE MODE")
  }

describe("record set kernel: concurrent sessions", () => {
  it("case 14: two replaces of one set leave exactly one of the sets", async () => {
    const { period } = newDay()
    const outcomes = await behind(
      (client) =>
        call(client, "w", replace(period, [{ region_id: ids.r1, price: 1 }])),
      "w",
      replace(period, [{ region_id: ids.r2, price: 2 }])
    )
    expect(outcomes).toEqual(["done"])
    expect(await stored(period)).toEqual(["r2 2.00 null"])
  })

  // Ключ порожній, тож зайвий `DELETE` умови не мав би й забрав би чужий рядок.
  // Замок таблиці ставить його після `COMMIT`, а читання набору — до.
  it("an empty replace of a register with an empty key leaves a foreign insert", async () => {
    const outcomes = await behind(
      async (client) => {
        await client.query(
          `INSERT INTO public.${GLOBAL_BANNER_TABLE} (text) VALUES ('foreign')`
        )
        await client.query(
          `LOCK TABLE public.${GLOBAL_BANNER_TABLE} IN SHARE MODE`
        )
      },
      "g",
      { filter: {}, records: [], mode: "replace", table: GLOBAL_BANNER_TABLE }
    )
    expect(outcomes).toEqual(["done"])
    const { rows } = await setup.query(
      `SELECT s.text FROM public.${GLOBAL_BANNER_TABLE} s`
    )
    expect(rows).toEqual([{ text: "foreign" }])
  })

  it("case 18: two merges create one key, the later fields win", async () => {
    const { period } = newDay()
    const outcomes = await behind(
      (client) =>
        call(
          client,
          "w",
          merge(period, [{ region_id: ids.r1, price: 1, comment: "first" }])
        ),
      "w",
      merge(period, [{ region_id: ids.r1, price: 2 }])
    )
    expect(outcomes).toEqual([RACE, "done"])
    expect(await stored(period)).toEqual(["r1 2.00 first"])
  })

  it("the last writer wins without expected: four merges of one key", async () => {
    const { period } = newDay()
    await seed(period, { region_id: ids.r1, price: 1, comment: "seed" })
    const record = (price: number) =>
      merge(period, [{ region_id: ids.r1, price }])
    const [first, ...others] = sessions as [pg.Client, ...pg.Client[]]
    await first.query("BEGIN")
    let pending: Promise<Outcome[]>[] = []
    try {
      expect(await call(first, "w", record(10))).toBe("done")
      pending = others.map((client, i) => command(client, "w", record(11 + i)))
      for (const pid of pids.slice(1)) await waitForLock(observer, pid)
      await first.query("COMMIT")
      expect(await Promise.all(pending)).toEqual(others.map(() => ["done"]))
    } finally {
      await first.query("ROLLBACK")
      await Promise.allSettled(pending)
    }
    expect((await stored(period))[0]).toMatch(/^r1 1[123]\.00 seed$/)
  })

  describe("a foreign change of a record between the read and the write", () => {
    const one = { region_id: "", price: 1, comment: "one" }
    const all = {
      project_id: null,
      about_type: null,
      about_id: null,
    }
    const cases: [
      name: string,
      set: string,
      write: (period: string, r1: Fields) => WriteCall,
      outcomes: Outcome[],
      left: string[],
    ][] = [
      [
        "case 7: another field, no expected: both changes stay",
        "comment = 'other'",
        (p, r1) => merge(p, [{ ...r1, price: 5 }]),
        ["done"],
        ["r1 5.00 other"],
      ],
      [
        "the same field, no expected: the last one wins",
        "price = 50",
        (p, r1) => merge(p, [{ ...r1, price: 5 }]),
        ["done"],
        ["r1 5.00 one"],
      ],
      [
        "case 25: another field, expected: both changes stay",
        "comment = 'other'",
        (p, r1) => merge(p, [{ ...r1, price: 5 }], [{ ...r1, price: 1 }]),
        ["done"],
        ["r1 5.00 other"],
      ],
      [
        "case 27: the same field, expected: conflict, the foreign value stays",
        "price = 50",
        (p, r1) => merge(p, [{ ...r1, price: 5 }], [{ ...r1, price: 1 }]),
        [RACE, CONFLICT],
        ["r1 50.00 one"],
      ],
      [
        "case 26: delete with expected: conflict, the foreign value stays",
        "price = 50",
        (p, r1) =>
          replace(p, [], [{ ...r1, ...all, price: 1, comment: "one" }]),
        [RACE, CONFLICT],
        ["r1 50.00 one"],
      ],
      [
        "delete without expected: the set is gone",
        "price = 50",
        (p) => replace(p, []),
        ["done"],
        [],
      ],
    ]
    it.each(cases)("%s", async (_, set, write, outcomes, left) => {
      const { period } = newDay()
      const r1 = { region_id: ids.r1 }
      await seed(period, { ...one, ...r1 })
      expect(
        await behind(foreign(period, set), "w", write(period, r1))
      ).toEqual(outcomes)
      expect(await stored(period)).toEqual(left)
    })

    const vanished: [
      name: string,
      write: (period: string, r1: Fields) => WriteCall,
      outcomes: Outcome[],
      left: string[],
    ][] = [
      [
        "merge writes it anew",
        (p, r1) => merge(p, [{ ...r1, price: 5 }]),
        [RACE, "done"],
        ["r1 5.00 null"],
      ],
      [
        "a delete is done by the repeat",
        (p) => replace(p, []),
        [RACE, "done"],
        [],
      ],
      [
        "a delete with expected is a conflict",
        (p, r1) =>
          replace(p, [], [{ ...r1, ...all, price: 1, comment: "one" }]),
        [RACE, CONFLICT],
        [],
      ],
    ]
    it.each(vanished)(
      "a vanished record: %s",
      async (_, write, outcomes, left) => {
        const { period } = newDay()
        const r1 = { region_id: ids.r1 }
        await seed(period, { ...one, ...r1 })
        expect(await behind(vanish(period), "w", write(period, r1))).toEqual(
          outcomes
        )
        expect(await stored(period)).toEqual(left)
      }
    )

    // Поєднання з названим регіоном оброблюється першим, друге — чисте.
    it("a race in the first of two patterns is not lost", async () => {
      const { period } = newDay()
      const records = [
        { ...one, region_id: ids.r1 },
        { price: 2, comment: "x" },
      ]
      await seed(period, ...records)
      expect(
        await behind(
          foreign(period, "price = 50"),
          "w",
          replace(
            period,
            [],
            records.map((record) => ({ ...all, ...record }))
          )
        )
      ).toEqual([RACE, CONFLICT])
      expect(await stored(period)).toEqual(["- 2.00 x", "r1 50.00 one"])
    })

    it("one vanished record of two is a race, not a skipped one", async () => {
      const { period } = newDay()
      await seed(
        period,
        { ...one, region_id: ids.r1 },
        { ...one, region_id: ids.r2 }
      )
      expect(
        await behind(
          vanish(period),
          "w",
          merge(period, [
            { region_id: ids.r1, price: 5 },
            { region_id: ids.r2, price: 6 },
          ])
        )
      ).toEqual([RACE, "done"])
      expect(await stored(period)).toEqual(["r1 5.00 null", "r2 6.00 one"])
    })

    it("half of a pair is written with the half it was judged with", async () => {
      const { period } = newDay()
      await seed(period, {
        region_id: ids.r1,
        about_type: "region",
        about_id: ids.r1,
      })
      expect(
        await behind(
          foreign(period, `about_type = 'project', about_id = '${ids.PA}'`),
          "w",
          merge(period, [{ region_id: ids.r1, about_id: ids.r2 }])
        )
      ).toEqual(["done"])
      const { rows } = await setup.query(
        `SELECT s.about_type AS t, s.about_id AS i FROM public.${TABLE} s WHERE s.period = ${STORED}`,
        [period]
      )
      expect(rows).toEqual([{ t: "region", i: ids.r2 }])
    })
  })

  describe("a command between the read of the set and its first write", () => {
    const between = (
      before: (client: pg.Client) => Promise<unknown>,
      user: string,
      write: WriteCall
    ) => behind(parked(before), user, write, "public.region")

    it("case 29: a record merged there stays, the replace is done", async () => {
      const { period } = newDay()
      await seed(period, { region_id: ids.r1, price: 1 })
      expect(
        await between(
          (client) =>
            call(client, "w", merge(period, [{ region_id: ids.r2, price: 2 }])),
          "w",
          replace(period, [{ price: 3 }])
        )
      ).toEqual(["done"])
      expect(await stored(period)).toEqual(["- 3.00 null", "r2 2.00 null"])
    })

    /** Зміни прав `wide` закомічено; повертає їх назад. */
    const restoring = async (fn: () => Promise<void>) => {
      const table = "public.org_roles_delta"
      const { rows } = await setup.query<Fields>(
        `SELECT * FROM ${table} WHERE parent_id = $1`,
        [ids.wideRole]
      )
      try {
        await fn()
      } finally {
        await setup.query("BEGIN")
        await inMaintenance(setup, async () => {
          await setup.query(`DELETE FROM ${table} WHERE parent_id = $1`, [
            ids.wideRole,
          ])
        })
        for (const row of rows) await insert(setup, "org_roles_delta", row)
        await setup.query("COMMIT")
      }
    }
    /** Лишає ролі `wide` тільки заборони `denied`. */
    const revoke = (denied: readonly Delta[]) => (client: pg.Client) =>
      inMaintenance(client, async () => {
        await client.query(
          "DELETE FROM public.org_roles_delta WHERE parent_id = $1",
          [ids.wideRole]
        )
        for (const [i, delta] of denied.entries()) {
          const row: Fields = orgDeltaRow(ids.A!, ids.wideRole!, i + 1, delta)
          const columns = Object.keys(row)
          await client.query(
            `INSERT INTO public.org_roles_delta (${columns.join(", ")}) VALUES (${columns.map((_, k) => `$${k + 1}`).join(", ")})`,
            Object.values(row)
          )
        }
      })
    const inRegion = (action: string): Delta => [
      "deny",
      TABLE,
      action,
      "dimension",
      REGION_DIMENSION_ID,
    ]

    it.each<[string, Delta[], (p: string) => WriteCall, Outcome[]]>([
      [
        "write is revoked before a change",
        [inRegion("write")],
        (p) => merge(p, [{ region_id: ids.r1, price: 5 }]),
        [SKIPPED],
      ],
      [
        "write is revoked before a delete",
        [inRegion("write")],
        (p) => replace(p, []),
        [SKIPPED],
      ],
      [
        "read is revoked too: the record is invisible, the repeat has no right",
        [inRegion("read")],
        (p) => merge(p, [{ region_id: ids.r1, price: 5 }]),
        [RACE, NO_RIGHT],
      ],
      [
        "read is revoked before a delete: the hidden record is not taken for gone",
        [inRegion("read")],
        (p) => replace(p, []),
        [RACE, NO_RIGHT],
      ],
    ])("%s", (_, denied, write, outcomes) =>
      restoring(async () => {
        const { period } = newDay()
        await seed(period, { region_id: ids.r1, price: 1 })
        expect(await between(revoke(denied), "wide", write(period))).toEqual(
          outcomes
        )
        expect(await stored(period)).toEqual(["r1 1.00 null"])
      })
    )

    // Замок набору стоїть між судом права й читанням: заміна чекає на ньому,
    // поки право забирають, і порожній набір не означає «нічого видаляти».
    it("the right is revoked while an empty replace waits for the set lock", () =>
      restoring(async () => {
        const { period } = newDay()
        await seed(period, { region_id: ids.r1, price: 1 })
        const outcomes = await behind(
          async (client) => {
            // Той самий набір без змін: замок узято, записів не торкнуто
            const same = replace(period, [{ region_id: ids.r1, price: 1 }])
            expect(await call(client, "w", same)).toBe("done")
            // Права править власник, а не команда
            await setLocalSetting(client, COMMAND_SETTING, "")
            await setLocalSetting(client, SESSION_CLAIMS_SETTING, "")
            await revoke([inRegion("write"), inRegion("read")])(client)
          },
          "wide",
          replace(period, []),
          "advisory"
        )
        expect(await stored(period)).toEqual(["r1 1.00 null"])
        expect(outcomes).toEqual([NO_RIGHT])
      }))

    // Недостачі тут немає: відмовляє сама політика `INSERT`.
    it("the right to insert is revoked: refused by the policy, once", () =>
      restoring(async () => {
        const { period } = newDay()
        expect(
          await between(
            revoke([inRegion("write"), ["deny", TABLE, "append", "any"]]),
            "wide",
            merge(period, [{ region_id: ids.r1, price: 5 }])
          )
        ).toEqual([
          `42501 new row violates row-level security policy for table "${TABLE}"`,
        ])
        expect(await stored(period)).toEqual([])
      }))
  })

  // `40P01` не перевіряється: чи станеться він, вирішує план. Доказ — обидві
  // команди завершились, і кожна записала набір цілим.
  it("two sets with the same keys in reverse order are both written", async () => {
    const [first, second, holder] = sessions as [
      pg.Client,
      pg.Client,
      pg.Client,
    ]
    const days = Array.from({ length: 10 }, () => newDay().period)
    for (const period of days)
      await seed(period, { region_id: ids.r1, price: 1 })
    const write = (order: string[], price: number): WriteCall => ({
      filter: { org_id: ids.A, region_id: ids.r1 },
      records: order.map((period) => ({ period, price })),
      mode: "merge",
    })
    await holder.query("BEGIN")
    let pending: Promise<Outcome[]>[] = []
    try {
      await holder.query(
        `SELECT 1 FROM public.${TABLE} s WHERE s.period = ANY (SELECT date_trunc('day', d, 'Europe/Kyiv') FROM unnest($1::timestamptz[]) d) FOR UPDATE`,
        [days.slice(4, 6)]
      )
      pending = [
        command(first, "w", write(days, 7)),
        command(second, "w", write([...days].reverse(), 8)),
      ]
      await waitForLock(observer, pids[0]!)
      await waitForLock(observer, pids[1]!)
      await holder.query("ROLLBACK")
      for (const outcomes of await Promise.all(pending))
        expect(outcomes.at(-1)).toBe("done")
    } finally {
      await holder.query("ROLLBACK")
      await Promise.allSettled(pending)
    }
    const left = (await Promise.all(days.map(stored))).flat()
    expect(left).toHaveLength(days.length)
    expect(new Set(left).size).toBe(1)
    expect(left[0]).toMatch(/^r1 [78]\.00 null$/)
  }, 30_000)

  // Замок набору серіалізує заміни лише тоді, коли оператор після нього бачить
  // закомічене; `READ COMMITTED` — контроль того самого виклику.
  it.each([
    ["REPEATABLE READ", ISOLATION],
    ["SERIALIZABLE", ISOLATION],
    ["READ COMMITTED", "done"],
  ])("under %s: %s", async (level, outcome) => {
    const { period } = newDay()
    const client = sessions[0]!
    await client.query(`BEGIN ISOLATION LEVEL ${level}`)
    try {
      expect(
        await call(
          client,
          "w",
          replace(period, [{ region_id: ids.r1, price: 1 }])
        )
      ).toBe(outcome)
    } finally {
      await client.query("ROLLBACK")
    }
  })
})

/**
 * Тепла сесія: ядро вже виконувалось у цьому з'єднанні, а потім інша сесія
 * закомітила обмін двох колонок місцями. План зі старою формою рядка клав би
 * значення не у свої колонки чи читав би їх порожніми, і чуже посилання пройшло
 * б без перевірки. `price` і `comment` несуть цифри, тож обмін не видала б
 * помилка приведення. Кожен випадок має свою сесію: застаріла форма живе до
 * кінця з'єднання. Останній у файлі, бо комітить `ALTER` у теговану базу.
 * `ALTER` у тій самій транзакції тут не перевіряється (#678).
 */
describe("record set kernel: a warm session after a column reorder", () => {
  type Swap = readonly [string, string]
  const order = async (client: pg.Client, names: Swap) =>
    (
      await client.query<{ name: string; type: string }>(
        "SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attname = ANY ($2) ORDER BY a.attnum",
        [`public.${TABLE}`, names]
      )
    ).rows

  /** Міняє дві колонки місцями; `DROP` знімає їхні гранти, тож їх повертає. */
  const reorder = async (client: pg.Client, names: Swap) => {
    const columns = await order(client, names)
    const extras = async () =>
      (
        await client.query<{ sql: string }>(
          "SELECT format('ALTER TABLE %s ADD CONSTRAINT %I %s', c.conrelid::regclass, c.conname, pg_get_constraintdef(c.oid)) AS sql FROM pg_constraint c WHERE c.conrelid = $1::regclass AND c.contype <> 'n' UNION ALL SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i WHERE i.indrelid = $1::regclass AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid) UNION ALL SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t WHERE t.tgrelid = $1::regclass AND NOT t.tgisinternal",
          [`public.${TABLE}`]
        )
      ).rows.map((r) => r.sql)
    const had = await extras()
    const { rows: grants } = await client.query<{ sql: string }>(
      `SELECT format('GRANT %s (%I) ON public.${TABLE} TO %s', x.privilege_type, a.attname, x.grantee::regrole) AS sql FROM pg_attribute a CROSS JOIN aclexplode(a.attacl) x WHERE a.attrelid = $1::regclass AND a.attname = ANY ($2)`,
      [`public.${TABLE}`, names]
    )
    const reversed = [...columns].reverse()
    await client.query(
      `ALTER TABLE public.${TABLE} ${columns.map((c) => `DROP COLUMN ${c.name}`).join(", ")}`
    )
    await client.query(
      `ALTER TABLE public.${TABLE} ${reversed.map((c) => `ADD COLUMN ${c.name} ${c.type}`).join(", ")}`
    )
    for (const { sql } of grants) await client.query(sql)
    const kept = new Set(await extras())
    const lost = had.filter((sql) => !kept.has(sql))
    for (const sql of lost) await client.query(sql)
    expect(await order(client, names)).toEqual(reversed)
  }

  /** Кожна гілка запису за новий день: відповіді викликів і рядки дня. */
  const exercise = async (client: pg.Client) => {
    const { period } = newDay()
    const r1 = { region_id: ids.r1 }
    const outcomes: Outcome[] = []
    const run = async (user: string, write: WriteCall) => {
      await client.query("SAVEPOINT warm")
      const outcome = await call(client, user, write)
      if (outcome !== "done") await client.query("ROLLBACK TO SAVEPOINT warm")
      outcomes.push(outcome)
    }
    await run("w", merge(period, [{ ...r1, price: 3, comment: "7" }]))
    await run(
      "w",
      merge(
        period,
        [
          { ...r1, price: 4 },
          { price: 5, comment: "6" },
        ],
        [{ ...r1, price: 3 }]
      )
    )
    await run("w", {
      ...merge(period, [
        { ...r1, price: 9, comment: "9" },
        {
          region_id: ids.r2,
          subject_type: "region",
          subject_id: ids.r1,
          price: 8,
          comment: "2",
          project_id: ids.PA,
          about_type: "project",
          about_id: ids.PA,
        },
      ]),
      mode: "keepExisting",
    })
    // `n` змінює лише свій регіон r1.
    await run("n", merge(period, [{ region_id: ids.r2, price: 1 }]))
    await run("n", merge(period, [{ ...r1, comment: "1" }]))
    await run(
      "w",
      merge(period, [{ ...r1, about_type: "project", about_id: ids.PB }])
    )
    await run("w", merge(period, [{ ...r1, project_id: ids.PB }]))
    const { rows } = await client.query<{ row: Fields }>(
      `SELECT to_jsonb(s.*) - 'period' AS row FROM public.${TABLE} s WHERE s.period = ${STORED} ORDER BY s.price`,
      [period]
    )
    return { outcomes, rows: rows.map((r) => r.row) }
  }
  const expected = () => {
    const empty = {
      org_id: ids.A,
      region_id: null,
      subject_type: null,
      subject_id: null,
      project_id: null,
      about_type: null,
      about_id: null,
    }
    return {
      outcomes: [
        "done",
        "done",
        "done",
        NO_RIGHT,
        "done",
        "22023 command.invalid records.0.about_id",
        "22023 command.invalid records.0.project_id",
      ],
      rows: [
        { ...empty, region_id: ids.r1, price: 4, comment: "1" },
        { ...empty, price: 5, comment: "6" },
        {
          org_id: ids.A,
          region_id: ids.r2,
          subject_type: "region",
          subject_id: ids.r1,
          price: 8,
          comment: "2",
          project_id: ids.PA,
          about_type: "project",
          about_id: ids.PA,
        },
      ],
    }
  }

  it.each<[string, Swap]>([
    ["fields", ["price", "comment"]],
    ["a reference", ["about_type", "about_id"]],
  ])("%s", async (_, swap) => {
    const client = await db.connect()
    try {
      await client.query("BEGIN")
      expect(await exercise(client)).toEqual(expected())
      await client.query("COMMIT")
      await setup.query("BEGIN")
      try {
        await reorder(setup, swap)
        await setup.query("COMMIT")
      } finally {
        await setup.query("ROLLBACK")
      }
      await client.query("BEGIN")
      expect(await exercise(client)).toEqual(expected())
    } finally {
      await client.query("ROLLBACK")
      await client.end()
    }
  })
})
