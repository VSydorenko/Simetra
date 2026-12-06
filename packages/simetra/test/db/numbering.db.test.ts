import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { compile } from "simetra/compiler"
import { quoteIdent } from "simetra/model"
import { renderDesiredState } from "simetra/schema"
import {
  catalog,
  document,
  expectClean,
  metaFiles,
  numerator,
  project,
} from "../../src/compiler/__tests__/helpers"
import {
  superuserClient,
  testDatabaseName,
  testRoleName,
  testSuperuserUrl,
  waitForLock,
  withSessionOptions,
} from "./connection"
import { attempt, refusalOf } from "./numbering.support"
import { testProvider } from "./profile"

/**
 * Лічильник і реєстр номерів на справжньому Postgres (нумерація §5.2–§5.4,
 * К1 задача 2). Рівень DB, бо порядок тригерів, замок рядка лічильника,
 * `NULLS NOT DISTINCT` індексу й гонка двох транзакцій вирішує Postgres, а не
 * текст SQL. База тегована й закомічена: паралельні транзакції бачать одна
 * одну лише після `COMMIT`. Під власником (тригери нумерації — `SECURITY
 * DEFINER`, тож шлях ролі команд лежить у `numbering-rights.db.test.ts`).
 * Кожен кейс має власні таблиці чи значення, що не перетинаються з іншими:
 * лічильник ключа живе в закомічених даних усієї бази.
 */

const owner = testRoleName("nm_own")
const database = testDatabaseName("nm")

const inDatabase = (): string => {
  const url = new URL(testSuperuserUrl())
  url.pathname = `/${database}`
  return url.toString()
}
const ownerUrl = (): string =>
  withSessionOptions(inDatabase(), `-c role=${quoteIdent(owner)}`)

const ID = (n: number) =>
  `00000000-0000-4000-8000-0000000b${String(n).padStart(4, "0")}`
const CODES = ID(1) // спільний нумератор Alpha й Beta
const ALPHA = ID(11)
const BETA = ID(12)
const GAMMA = ID(13)
const DELTA = ID(14)
const RACERS = ID(15)
const MANUAL = ID(16)
const FREED = ID(17)
const WIPE = ID(18)
const LAST = ID(19)
const INVOICE = ID(20)
const SERIAL = ID(21)
const COUNTED = ID(22)

/** Каталог з власним неявним нумератором: рядковий код 9, `unique`, `autonumber`. */
const own = (name: string, id: string) =>
  [`catalogs/${name}/${name}.meta.json`, catalog(name, { id })] as const

async function model() {
  const files = metaFiles({
    "project.meta.json": project({ database: { provider: testProvider() } }),
    "numerators/Codes/Codes.meta.json": numerator("Codes", {
      id: CODES,
      numberType: "String",
      numberLength: 9,
      numberPeriodicity: "None",
      unique: true,
      autonumber: true,
    }),
    ...Object.fromEntries(
      [
        ["Alpha", ALPHA],
        ["Beta", BETA],
      ].map(([name, id]) => [
        `catalogs/${name}/${name}.meta.json`,
        catalog(name!, {
          id,
          numerator: { kind: "Numerator", name: "Codes" },
        }),
      ])
    ),
    ...Object.fromEntries([
      own("Gamma", GAMMA),
      own("Delta", DELTA),
      own("Racers", RACERS),
      own("Manual", MANUAL),
      own("Freed", FREED),
      own("Wipe", WIPE),
      own("Last", LAST),
    ]),
    // Числовий номер: запис назад у цілу колонку й текст у реєстрі
    "numerators/Serial/Serial.meta.json": numerator("Serial", {
      id: SERIAL,
      numberType: "Number",
      numberLength: 9,
      numberPeriodicity: "None",
      unique: true,
      autonumber: true,
    }),
    "catalogs/Counted/Counted.meta.json": catalog("Counted", {
      id: COUNTED,
      numerator: { kind: "Numerator", name: "Serial" },
    }),
    // Період `Year` (типовий документа): зміна дати в інший період
    "documents/Invoice/Invoice.meta.json": document("Invoice", { id: INVOICE }),
  })
  const result = await compile(files)
  expectClean(result)
  return result.model!
}

const clients: pg.Client[] = []
async function connect(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: ownerUrl() })
  await client.connect()
  clients.push(client)
  return client
}

/** Кейс у транзакції, яку відкочено: закомічені дані інших кейсів не міняються. */
async function rolledBack(fn: (client: pg.Client) => Promise<void>) {
  const client = await connect()
  await client.query("BEGIN")
  try {
    await fn(client)
  } finally {
    await client.query("ROLLBACK")
  }
}

const insertCatalog = (
  client: pg.Client,
  table: string,
  code: string | null,
  id: string = randomUUID()
) =>
  client.query(
    `INSERT INTO public.${table} (id, code, description) VALUES ($1, $2, 'row') RETURNING id, code`,
    [id, code]
  )

const registry = async (client: pg.Client, rowId: string) =>
  (
    await client.query<{ object: string; number: string }>(
      "SELECT object::text, number FROM simetra.numbers WHERE row_id = $1 ORDER BY object",
      [rowId]
    )
  ).rows

const registryCount = async (client: pg.Client, object: string) =>
  Number(
    (
      await client.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM simetra.numbers WHERE object = $1",
        [object]
      )
    ).rows[0]!.n
  )

const counters = async (client: pg.Client, numerator: string) =>
  (
    await client.query<{ prefix: string; last: string }>(
      "SELECT prefix, last_value::text AS last FROM simetra.number_counters WHERE numerator = $1 ORDER BY prefix",
      [numerator]
    )
  ).rows.map((r) => [r.prefix, r.last])

const nine = (n: number) => String(n).padStart(9, "0")

beforeAll(async () => {
  const sql = renderDesiredState(await model()).sql
  const admin = new pg.Client({ connectionString: testSuperuserUrl() })
  await admin.connect()
  try {
    await admin.query(`CREATE ROLE ${quoteIdent(owner)} NOLOGIN`)
    await admin.query(
      `CREATE DATABASE ${quoteIdent(database)} OWNER ${quoteIdent(owner)}`
    )
  } finally {
    await admin.end()
  }
  const deployer = await connect()
  await deployer.query("BEGIN")
  await deployer.query(sql)
  await deployer.query("COMMIT")
}, 120_000)

afterAll(async () => {
  for (const client of clients) await client.end().catch(() => undefined)
  const failures: unknown[] = []
  const admin = new pg.Client({ connectionString: testSuperuserUrl() })
  await admin.connect()
  try {
    // База спершу: роль, що володіє нею, разом із базою не зникне
    for (const sql of [
      `DROP DATABASE IF EXISTS ${quoteIdent(database)} WITH (FORCE)`,
      `DROP ROLE IF EXISTS ${quoteIdent(owner)}`,
    ])
      await admin.query(sql).catch((e: unknown) => failures.push(e))
  } finally {
    await admin.end()
  }
  if (failures.length > 0) throw failures[0]
}, 60_000)

describe("numbering counter and registry in Postgres", () => {
  // Паралельність: рядок лічильника замкнений до `COMMIT`, тож записи того
  // самого ключа йдуть по черзі. Кожна транзакція тримає замок ще 150 мс, щоб
  // решта справді стала в чергу; без upsert (читання `last_value` окремим
  // запитом) вони прочитали б однакове число.
  it("case 1: N concurrent transactions of one key get N different consecutive numbers", async () => {
    const N = 6
    const racers = await Promise.all(Array.from({ length: N }, connect))
    const numbers = await Promise.all(
      racers.map(async (client) => {
        await client.query("BEGIN")
        const { rows } = await insertCatalog(client, "racers", null)
        await client.query("SELECT pg_sleep(0.15)")
        await client.query("COMMIT")
        return rows[0]!.code as string
      })
    )
    expect([...numbers].sort()).toEqual(
      Array.from({ length: N }, (_, i) => nine(i + 1))
    )
  })

  it("case 2: a manual number above the counter moves it, the next automatic one follows; another prefix has its own counter", async () => {
    await rolledBack(async (client) => {
      await insertCatalog(client, "manual", nine(50))
      expect((await insertCatalog(client, "manual", null)).rows[0]!.code).toBe(
        nine(51)
      )
      // Префікс `AB`: його лічильник окремий і автоматичної серії не рухає
      await insertCatalog(client, "manual", "AB0000007")
      expect((await insertCatalog(client, "manual", null)).rows[0]!.code).toBe(
        nine(52)
      )
      expect(await counters(client, MANUAL)).toEqual([
        ["", "52"],
        ["AB", "7"],
      ])
    })
  })

  // Обидві таблиці ділять нумератор `Codes`; `UNIQUE` шапки на кожній таблиці
  // окремо, тож відмову між таблицями дає лише індекс реєстру.
  it("case 3: two concurrent writers of one manual number into two tables of a numerator — one passes, the other is a unique violation", async () => {
    // Очікування на замку видно в `pg_stat_activity` лише тому, хто не обмежений
    // роллю власника: спостерігач — суперкористувач стека, лише читає.
    const [first, second] = await Promise.all([connect(), connect()])
    const observer = await superuserClient(database)
    await first.query("BEGIN")
    await second.query("BEGIN")
    const pid = (
      await second.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
    ).rows[0]!.pid
    try {
      await insertCatalog(first, "alpha", "CONC00001")
      const blocked = insertCatalog(second, "beta", "CONC00001").then(
        () => "ok" as const,
        refusalOf
      )
      // Друга транзакція чекає кінця першої на індексі реєстру
      await waitForLock(observer, pid)
      await first.query("COMMIT")
      expect(await blocked).toMatchObject({
        code: "23505",
        constraint: "beta_number_unique",
        table: "beta",
        schema: "public",
      })
    } finally {
      await second.query("ROLLBACK")
      // Без закоміченого запису першої транзакції спостерігач нічого не бачить
      const { rows } = await observer.query(
        "SELECT object::text FROM simetra.numbers WHERE number = 'CONC00001'"
      )
      await observer.end()
      expect(rows).toEqual([{ object: ALPHA }])
    }
  })

  it("case 4: the same UUID and the same number in two tables of a numerator is refused; the same UUID with different numbers passes as two registry rows", async () => {
    await rolledBack(async (client) => {
      const id = randomUUID()
      await insertCatalog(client, "alpha", "SAMEID001", id)
      expect(
        await attempt(
          client,
          "INSERT INTO public.beta (id, code, description) VALUES ($1, 'SAMEID001', 'row')",
          [id]
        )
      ).toMatchObject({ code: "23505", constraint: "beta_number_unique" })
      // Другий рядок із тим самим UUID, інший номер: ключ реєстру — (object, row_id)
      const other = randomUUID()
      await insertCatalog(client, "alpha", "SAMEID002", other)
      await insertCatalog(client, "beta", "SAMEID003", other)
      expect(await registry(client, other)).toEqual([
        { object: ALPHA, number: "SAMEID002" },
        { object: BETA, number: "SAMEID003" },
      ])
    })
  })

  it("case 7: changing a number or a period frees the old number for another row", async () => {
    await rolledBack(async (client) => {
      const { rows } = await insertCatalog(client, "freed", "FREE00001")
      await client.query(
        "UPDATE public.freed SET code = 'FREE00002' WHERE id = $1",
        [rows[0]!.id]
      )
      expect(
        (await insertCatalog(client, "freed", "FREE00001")).rows[0]!.code
      ).toBe("FREE00001")
      expect(await registry(client, rows[0]!.id)).toEqual([
        { object: FREED, number: "FREE00002" },
      ])
      // Період: той самий номер у новому періоді; старий період вільний
      const invoice = randomUUID()
      await client.query(
        "INSERT INTO public.invoice (id, date, number) VALUES ($1, '2025-03-01T10:00:00Z', 'INV0000001')",
        [invoice]
      )
      await client.query(
        "UPDATE public.invoice SET date = '2026-03-01T10:00:00Z' WHERE id = $1",
        [invoice]
      )
      expect(
        await attempt(
          client,
          "INSERT INTO public.invoice (id, date, number) VALUES (gen_random_uuid(), '2025-05-05T10:00:00Z', 'INV0000001')"
        )
      ).toBe("ok")
      // У новому періоді номер зайнятий
      expect(
        await attempt(
          client,
          "INSERT INTO public.invoice (id, date, number) VALUES (gen_random_uuid(), '2026-05-05T10:00:00Z', 'INV0000001')"
        )
      ).toMatchObject({ code: "23505" })
    })
  })

  it("case 8: deleting a row frees its number", async () => {
    await rolledBack(async (client) => {
      const { rows } = await insertCatalog(client, "freed", "GONE00001")
      await client.query("DELETE FROM public.freed WHERE id = $1", [
        rows[0]!.id,
      ])
      expect(await registry(client, rows[0]!.id)).toEqual([])
      expect(
        await attempt(
          client,
          "INSERT INTO public.freed (id, code, description) VALUES (gen_random_uuid(), 'GONE00001', 'row')"
        )
      ).toBe("ok")
    })
  })

  it("case 13: TRUNCATE of the object table removes its registry rows", async () => {
    await rolledBack(async (client) => {
      for (let i = 0; i < 3; i++) await insertCatalog(client, "wipe", null)
      expect(await registryCount(client, WIPE)).toBe(3)
      await client.query("TRUNCATE public.wipe")
      expect(await registryCount(client, WIPE)).toBe(0)
    })
  })

  it("case 15: a numerator shared by two catalogs gives one series of numbers", async () => {
    await rolledBack(async (client) => {
      const codes = [
        (await insertCatalog(client, "alpha", null)).rows[0]!.code,
        (await insertCatalog(client, "beta", null)).rows[0]!.code,
        (await insertCatalog(client, "alpha", null)).rows[0]!.code,
      ]
      expect(codes).toEqual([nine(1), nine(2), nine(3)])
      expect((await counters(client, CODES)).map(([p]) => p)).toContain("")
    })
  })

  it("case 18: deleting the last row does not give its number back", async () => {
    await rolledBack(async (client) => {
      const first = (await insertCatalog(client, "last", null)).rows[0]!
      expect(first.code).toBe(nine(1))
      await client.query("DELETE FROM public.last WHERE id = $1", [first.id])
      expect((await insertCatalog(client, "last", null)).rows[0]!.code).toBe(
        nine(2)
      )
    })
  })

  // Два різні нумератори (власні неявні) з тим самим скоупом, періодом і
  // номером не заважають один одному: індекс реєстру — у межах нумератора
  it("two different numerators with the same scope, period and number both pass", async () => {
    await rolledBack(async (client) => {
      await insertCatalog(client, "gamma", "TWIN00001")
      expect(
        await attempt(
          client,
          "INSERT INTO public.delta (id, code, description) VALUES (gen_random_uuid(), 'TWIN00001', 'row')"
        )
      ).toBe("ok")
    })
  })

  // Рядок міг лишитись без номера (тригер призначення вимкнено): `UPDATE`
  // наявного рядка теж дає номер і рядок реєстру
  it("an UPDATE of an existing row with an empty number gets the next number and a registry row", async () => {
    await rolledBack(async (client) => {
      await client.query(
        "ALTER TABLE public.gamma DISABLE TRIGGER gamma_simetra_number"
      )
      const { rows } = await insertCatalog(client, "gamma", null)
      expect(rows[0]!.code).toBeNull()
      expect(await registry(client, rows[0]!.id)).toEqual([])
      await client.query(
        "ALTER TABLE public.gamma ENABLE TRIGGER gamma_simetra_number"
      )
      const updated = await client.query<{ code: string }>(
        "UPDATE public.gamma SET description = 'z' WHERE id = $1 RETURNING code",
        [rows[0]!.id]
      )
      expect(updated.rows[0]!.code).toBe(nine(1))
      expect(await registry(client, rows[0]!.id)).toEqual([
        { object: GAMMA, number: nine(1) },
      ])
    })
  })

  // І5: відмова називає реквізит і таблицю, а не значення номера: у
  // повідомленні, деталі й підказці його немає
  it("the unique refusal of the registry does not carry the number value", async () => {
    await rolledBack(async (client) => {
      // Між таблицями нумератора: `UNIQUE` шапки (його деталь називає
      // значення) на другій таблиці номера не бачить, відмову дає реєстр
      await insertCatalog(client, "alpha", "SECRET007")
      const refusal = await attempt(
        client,
        "INSERT INTO public.beta (id, code, description) VALUES (gen_random_uuid(), 'SECRET007', 'row')"
      )
      expect(refusal).toMatchObject({ code: "23505" })
      const text = JSON.stringify(refusal)
      expect(text).not.toContain("SECRET007")
    })
  })

  // Дані рядка читаються за іменами з аргументів тригера: колонку, яку скинули
  // з-під тригера (залежності від аргументів немає), тригер називає вголос, а
  // не губить номер, скоуп чи період мовчки
  it.each([
    [
      "assignment: the number column is gone",
      "number_assign",
      "BEFORE INSERT",
      "NUM, 'String', '9', '', 'UTC', 'code', '', '', 'id', ''",
      "code",
    ],
    [
      "assignment: the scope column is gone",
      "number_assign",
      "BEFORE INSERT",
      "NUM, 'String', '9', '', 'UTC', 'code', '', 'org', 'id', ''",
      "org",
    ],
    [
      "registry: the date column is gone",
      "number_registry",
      "AFTER INSERT",
      "OBJ, NUM, 'String', 'year', 'UTC', 'code', 'at', '', 'id', 'false', 'u'",
      "at",
    ],
    [
      "registry: the key column is gone",
      "number_registry",
      "AFTER INSERT",
      "OBJ, NUM, 'String', '', 'UTC', 'code', '', '', 'key', 'false', 'u'",
      "key",
    ],
  ])(
    "a trigger whose named column is gone refuses the write loudly (%s)",
    async (_, fn, event, args, dropped) => {
      await rolledBack(async (client) => {
        const numerator = randomUUID()
        const object = randomUUID()
        const filled = args
          .replaceAll("NUM", `'${numerator}'`)
          .replaceAll("OBJ", `'${object}'`)
        await client.query(
          "CREATE TABLE public.nm_cfg (id uuid, code text, org uuid, at timestamptz, key uuid)"
        )
        await client.query(
          `CREATE TRIGGER nm_cfg_t ${event} ON public.nm_cfg FOR EACH ROW EXECUTE FUNCTION simetra.${fn}(${filled})`
        )
        await client.query(`ALTER TABLE public.nm_cfg DROP COLUMN ${dropped}`)
        const refusal = await attempt(
          client,
          "INSERT INTO public.nm_cfg (id) VALUES (gen_random_uuid())"
        )
        expect(refusal).toMatchObject({
          code: "22023",
          message: "numbering.config",
          table: "nm_cfg",
        })
        // Ні лічильник, ні реєстр не рухнулись
        expect(await counters(client, numerator)).toEqual([])
        expect(await registryCount(client, object)).toBe(0)
      })
    }
  )

  it("a Number numerator writes the integer back and registers its text", async () => {
    await rolledBack(async (client) => {
      const first = await client.query<{ id: string; code: string }>(
        "INSERT INTO public.counted (id, description) VALUES (gen_random_uuid(), 'x') RETURNING id, code::text"
      )
      expect(first.rows[0]!.code).toBe("1")
      expect(await registry(client, first.rows[0]!.id)).toEqual([
        { object: COUNTED, number: "1" },
      ])
      await client.query(
        "INSERT INTO public.counted (id, code, description) VALUES (gen_random_uuid(), 40, 'old')"
      )
      const next = await client.query<{ code: string }>(
        "INSERT INTO public.counted (id, description) VALUES (gen_random_uuid(), 'x') RETURNING code::text"
      )
      expect(next.rows[0]!.code).toBe("41")
      expect(await counters(client, SERIAL)).toEqual([["", "41"]])
    })
  })
})
