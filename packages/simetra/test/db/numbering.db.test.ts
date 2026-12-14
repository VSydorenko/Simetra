import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { compile, type CompiledModel } from "simetra/compiler"
import { quoteIdent } from "simetra/model"
import {
  renderDesiredState,
  renderNumbersRebuild,
  renderNumbersVerify,
} from "simetra/schema"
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
 * Лічильник і реєстр номерів на справжньому Postgres
 * (`docs/architecture/numbering.md` «Лічильник і реєстр номерів», «Тригери
 * нумерації», «Порядок замків»). Рівень DB, бо порядок тригерів, замок рядка
 * лічильника, `NULLS NOT DISTINCT` індексу й гонка двох транзакцій вирішує
 * Postgres, а не текст SQL. База тегована й закомічена: паралельні транзакції
 * бачать одна одну лише після `COMMIT`. Під власником (тригери нумерації —
 * `SECURITY DEFINER`, тож шлях ролі команд лежить у
 * `numbering-rights.db.test.ts`). Кожен кейс має власні таблиці чи значення, що
 * не перетинаються з іншими: лічильник ключа живе в закомічених даних усієї бази.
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
const RESEEDED = ID(23)
const ORG = ID(24) // корінь скоупу `org`
const SCOPED = ID(25) // скоуплений довідник з власним унікальним нумератором
const LOOSE = ID(26) // нумератор без `unique`
const REWRITTEN = ID(27) // номер переписує обробник підписки
const BUNDLE = ID(28) // документ із ТЧ, період `Year`
const FLAT = ID(29) // документ із ТЧ без періодичності
const SNAP = ID(30)
const ORG_KIND = ID(31)

/** Довідник з власним неявним нумератором у скоупі `org`. */
const scopedOwn = (name: string, id: string) =>
  [
    `catalogs/${name}/${name}.meta.json`,
    catalog(name, { id, scope: "org" }),
  ] as const

const SECTION_BUNDLE = ID(41)
const SECTION_FLAT = ID(42)

/** Каталог з власним неявним нумератором: рядковий код 9, `unique`, `autonumber`. */
const own = (name: string, id: string) =>
  [
    `catalogs/${name}/${name}.meta.json`,
    catalog(name, { id, scope: "none" }),
  ] as const

async function model() {
  const files = metaFiles({
    "project.meta.json": project({
      database: { provider: testProvider() },
      // Пояс проєкту: 23:30 UTC 31 грудня тут уже 1 січня — наступний період
      timezone: "Europe/Kyiv",
      // Скоуп `org`: його значення — частина ключа лічильника й реєстру
      scopeKinds: [
        {
          id: ORG_KIND,
          name: "org",
          physicalName: "org_id",
          root: { object: { kind: "Catalog", name: "Organization" } },
          setFunction: { name: "org_ids" },
        },
      ],
    }),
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
          scope: "none",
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
      own("Reseeded", RESEEDED),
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
      scope: "none",
      numerator: { kind: "Numerator", name: "Serial" },
    }),
    // Період `Year` (типовий документа): зміна дати в інший період
    "documents/Invoice/Invoice.meta.json": document("Invoice", {
      id: INVOICE,
      scope: "none",
    }),
    "catalogs/Organization/Organization.meta.json": catalog("Organization", {
      id: ORG,
      scope: "org",
    }),
    ...Object.fromEntries([
      scopedOwn("Scoped", SCOPED),
      own("Rewritten", REWRITTEN),
      own("Snap", SNAP),
    ]),
    "catalogs/Loose/Loose.meta.json": catalog("Loose", {
      id: LOOSE,
      scope: "none",
      numbering: { unique: false },
    }),
    // Документи з ТЧ: рядок ТЧ бере `FOR KEY SHARE` на шапці (нумерація
    // «Порядок замків»)
    "documents/Bundle/Bundle.meta.json": document("Bundle", {
      id: BUNDLE,
      scope: "none",
      tabularSections: [
        {
          id: SECTION_BUNDLE,
          name: "lines",
          physicalName: "bundle_lines",
          attributes: [],
        },
      ],
    }),
    "documents/Flat/Flat.meta.json": document("Flat", {
      id: FLAT,
      scope: "none",
      numbering: { numberPeriodicity: "None" },
      tabularSections: [
        {
          id: SECTION_FLAT,
          name: "lines",
          physicalName: "flat_lines",
          attributes: [],
        },
      ],
    }),
  })
  const result = await compile(files)
  expectClean(result, { allow: ["rights.scope-kind-unread"] })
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

let built: CompiledModel
beforeAll(async () => {
  built = await model()
  const sql = renderDesiredState(built).sql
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
  // Обробник підписки застосунку: `BEFORE`-тригер із вільним іменем, що
  // переписує номер уже після призначення (нумерація «Тригери нумерації»; ім'я
  // йде за платформним тригером призначення в алфавіті)
  await deployer.query(`
    CREATE FUNCTION public.rewrite_code() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.code LIKE 'ORIG%' THEN
        NEW.code := 'REWR' || substr(NEW.code, 5);
      END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER zz_rewrite BEFORE INSERT OR UPDATE ON public.rewritten
      FOR EACH ROW EXECUTE FUNCTION public.rewrite_code();
  `)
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

  // Кейс 5: ключ унікальності — (нумератор, скоуп, період, номер)
  it("case 5: the same number in another period or scope passes, in the same one it is refused", async () => {
    await rolledBack(async (client) => {
      const insertInvoice = (number: string, date: string) =>
        attempt(
          client,
          "INSERT INTO public.invoice (id, date, number) VALUES (gen_random_uuid(), $1, $2)",
          [date, number]
        )
      expect(await insertInvoice("PER0000001", "2025-03-01T10:00:00Z")).toBe(
        "ok"
      )
      expect(await insertInvoice("PER0000001", "2026-03-01T10:00:00Z")).toBe(
        "ok"
      )
      expect(
        await insertInvoice("PER0000001", "2026-09-09T10:00:00Z")
      ).toMatchObject({ code: "23505", constraint: "invoice_number_unique" })

      const [one, two] = [randomUUID(), randomUUID()]
      for (const org of [one, two])
        await client.query(
          "INSERT INTO public.organization (id, description) VALUES ($1, 'org')",
          [org]
        )
      const insertScoped = (org: string, code: string) =>
        attempt(
          client,
          "INSERT INTO public.scoped (id, org_id, code, description) VALUES (gen_random_uuid(), $1, $2, 'row')",
          [org, code]
        )
      expect(await insertScoped(one, "SCOPE0001")).toBe("ok")
      expect(await insertScoped(two, "SCOPE0001")).toBe("ok")
      expect(await insertScoped(one, "SCOPE0001")).toMatchObject({
        code: "23505",
        constraint: "scoped_number_unique",
      })
    })
  })

  // Кейс 6: `AFTER`-тригер бачить номер, який справді записано
  it("case 6: a subscription handler that rewrites the number leaves the final value in the registry; a taken final value is refused", async () => {
    await rolledBack(async (client) => {
      const { rows } = await insertCatalog(client, "rewritten", "ORIG00001")
      expect(rows[0]!.code).toBe("REWR00001")
      expect(await registry(client, rows[0]!.id)).toEqual([
        { object: REWRITTEN, number: "REWR00001" },
      ])
      // Інший вхід, який обробник приводить до того самого значення
      expect(
        await attempt(
          client,
          "INSERT INTO public.rewritten (id, code, description) VALUES (gen_random_uuid(), 'ORIG00001', 'row')"
        )
      ).toMatchObject({ code: "23505", constraint: "rewritten_number_unique" })
      expect(
        await attempt(
          client,
          "INSERT INTO public.rewritten (id, code, description) VALUES (gen_random_uuid(), 'REWR00001', 'row')"
        )
      ).toMatchObject({ code: "23505" })
    })
  })

  // Кейс 9: `unique` нумератора — частковий індекс `WHERE uniq`
  it("case 9: a numerator without unique accepts the same number twice, with unique it is refused", async () => {
    await rolledBack(async (client) => {
      await insertCatalog(client, "loose", "LOOS00001")
      expect(
        await attempt(
          client,
          "INSERT INTO public.loose (id, code, description) VALUES (gen_random_uuid(), 'LOOS00001', 'row')"
        )
      ).toBe("ok")
      expect(await registryCount(client, LOOSE)).toBe(2)
      await insertCatalog(client, "gamma", "LOOS00001")
      expect(
        await attempt(
          client,
          "INSERT INTO public.gamma (id, code, description) VALUES (gen_random_uuid(), 'LOOS00001', 'row')"
        )
      ).toMatchObject({ code: "23505", constraint: "gamma_number_unique" })
    })
  })

  // Кейс 10 (нумерація «Порядок замків»): зміна номера шапки не бере `FOR
  // UPDATE`, тож рядок ТЧ, що бере `FOR KEY SHARE` на шапці, не чекає.
  // `lock_timeout` ловить очікування; оператор шапки міняє саме номер —
  // колонку, яку мав би унікальний індекс шапки.
  it.each([
    ["Year", "bundle", "HDR0000001", "HDR0000002"],
    ["None", "flat", "HDR0000011", "HDR0000012"],
  ])(
    "case 10 (нумерація «Порядок замків»): a header UPDATE of the number does not block a tabular section row insert (%s)",
    async (_, table, from, to) => {
      const holder = await connect()
      const writer = await connect()
      const id = randomUUID()
      await writer.query(
        `INSERT INTO public.${table} (id, date, number) VALUES ($1, now(), $2)`,
        [id, from]
      )
      await holder.query("BEGIN")
      try {
        await holder.query(
          `UPDATE public.${table} SET number = $2 WHERE id = $1`,
          [id, to]
        )
        await writer.query("BEGIN")
        await writer.query("SET LOCAL lock_timeout = '1500ms'")
        expect(
          await attempt(
            writer,
            `INSERT INTO public.${table}_lines (id, parent_id, line_number) VALUES (gen_random_uuid(), $1, 1)`,
            [id]
          )
        ).toBe("ok")
        await writer.query("ROLLBACK")
      } finally {
        await holder.query("ROLLBACK")
      }
    }
  )

  // Кейс 12: конфлікт із рядком, закоміченим після знімка, — `40001`, який T3
  // повторює (властивість індексу: кейс фіксує поведінку, мутації немає)
  it("case 12: a duplicate under REPEATABLE READ against a row committed after the snapshot is a serialization failure", async () => {
    const reader = await connect()
    const other = await connect()
    await reader.query("BEGIN ISOLATION LEVEL REPEATABLE READ")
    try {
      // Перший запит бере знімок
      await reader.query("SELECT count(*) FROM public.snap")
      await insertCatalog(other, "snap", "SNAP00001")
      expect(
        await attempt(
          reader,
          "INSERT INTO public.snap (id, code, description) VALUES (gen_random_uuid(), 'SNAP00001', 'row')"
        )
      ).toMatchObject({ code: "40001" })
    } finally {
      await reader.query("ROLLBACK")
    }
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

  it("case 19: the period of a number is computed in the project time zone", async () => {
    await rolledBack(async (client) => {
      const id = randomUUID()
      // 23:30 UTC 31 грудня — це вже 1 січня в Києві: період — 2026 (`Year`)
      await client.query(
        "INSERT INTO public.invoice (id, date, number) VALUES ($1, '2025-12-31T23:30:00Z', 'INV0000019')",
        [id]
      )
      expect(
        (
          await client.query<{ period: string }>(
            "SELECT period::text FROM simetra.numbers WHERE row_id = $1",
            [id]
          )
        ).rows
      ).toEqual([{ period: "2026-01-01" }])
      // Той самий період за поясом проєкту: номер зайнятий
      expect(
        await attempt(
          client,
          "INSERT INTO public.invoice (id, date, number) VALUES (gen_random_uuid(), '2026-06-01T10:00:00Z', 'INV0000019')"
        )
      ).toMatchObject({ code: "23505" })
      // За UTC це був би 2025 рік: у 2025-му за поясом номер вільний
      expect(
        await attempt(
          client,
          "INSERT INTO public.invoice (id, date, number) VALUES (gen_random_uuid(), '2025-12-31T10:00:00Z', 'INV0000019')"
        )
      ).toBe("ok")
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

  // Відмова називає реквізит і таблицю, а не значення номера: у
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
      "NUM, 'String', '9', '', 'UTC', 'code', '', '', 'id', '', 'text'",
      "code",
    ],
    [
      "assignment: the scope column is gone",
      "number_assign",
      "BEFORE INSERT",
      "NUM, 'String', '9', '', 'UTC', 'code', '', 'org', 'id', '', 'text'",
      "org",
    ],
    [
      "registry: the date column is gone",
      "number_registry",
      "AFTER INSERT",
      "OBJ, NUM, 'String', 'year', 'UTC', 'code', 'at', '', 'id', 'false', 'u', 'text'",
      "at",
    ],
    [
      "registry: the key column is gone",
      "number_registry",
      "AFTER INSERT",
      "OBJ, NUM, 'String', '', 'UTC', 'code', '', '', 'key', 'false', 'u', 'text'",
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

  // Короткий перелік аргументів: `TG_ARGV[i]` поза межами — `NULL`, і без
  // перевірки `TG_NARGS` рядок мовчки не потрапив би в реєстр
  it.each([
    [
      "number_assign",
      "BEFORE INSERT",
      "NUM, 'String', '9', '', 'UTC', 'code', '', '', 'id', ''",
    ],
    [
      "number_registry",
      "AFTER INSERT",
      "OBJ, NUM, 'String', '', 'UTC', 'code', '', '', 'id', 'false', 'u'",
    ],
  ])(
    "a hand-written short argument list of %s refuses the write loudly",
    async (fn, event, args) => {
      await rolledBack(async (client) => {
        const numerator = randomUUID()
        const object = randomUUID()
        const filled = args
          .replaceAll("NUM", `'${numerator}'`)
          .replaceAll("OBJ", `'${object}'`)
        await client.query("CREATE TABLE public.nm_short (id uuid, code text)")
        await client.query(
          `CREATE TRIGGER nm_short_t ${event} ON public.nm_short FOR EACH ROW EXECUTE FUNCTION simetra.${fn}(${filled})`
        )
        expect(
          await attempt(
            client,
            "INSERT INTO public.nm_short (id, code) VALUES (gen_random_uuid(), 'X')"
          )
        ).toMatchObject({
          code: "22023",
          message: "numbering.config",
          table: "nm_short",
        })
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
  // Службові функції викликає лише власник; кожна гілка читає таблицю об'єкта
  // тією самою вибіркою, що й тригер. «Верифікація після перебудови порожня» —
  // тавтологія, коли перебудова й перевірка беруть одну вибірку, тож реєстр
  // після перебудови порівнюється з рядками, які записав тригер: рядковий
  // номер, числовий і періодичний.
  describe("maintenance functions", () => {
    const written = async (client: pg.Client) => {
      for (let i = 0; i < 3; i++) await insertCatalog(client, "gamma", null)
      await insertCatalog(client, "gamma", "MANUAL001")
      for (let i = 0; i < 2; i++)
        await client.query(
          "INSERT INTO public.counted (id, description) VALUES (gen_random_uuid(), 'x')"
        )
      // Різні періоди (межа року за поясом проєкту)
      for (const date of [
        "2025-03-01T10:00:00Z",
        "2025-12-31T23:30:00Z",
        "2026-01-01T10:00:00Z",
      ])
        await client.query(
          "INSERT INTO public.invoice (id, date, number) VALUES (gen_random_uuid(), $1, 'INV' || to_char($1::timestamptz, 'YYMMDD'))",
          [date]
        )
    }
    const snapshot = async (client: pg.Client, object: string) =>
      (
        await client.query<{ r: string }>(
          "SELECT n::text AS r FROM simetra.numbers AS n WHERE object = $1 ORDER BY row_id",
          [object]
        )
      ).rows.map((r) => r.r)
    // Обслуговування — разовий SQL з моделі, його виконує власник
    const verify = async (client: pg.Client, object?: string) =>
      (
        await client.query<{ object: string; row_id: string; problem: string }>(
          `SELECT object::text, row_id::text, problem FROM (${renderNumbersVerify(built, object).replace(/;$/, "")}) AS v ORDER BY problem, row_id`
        )
      ).rows
    const rebuild = async (client: pg.Client, object: string) => {
      const results = await client.query(renderNumbersRebuild(built, object))
      return (results as unknown as { rowCount: number }[]).at(-1)!.rowCount
    }

    // Кейс 14: перевірка знаходить зіпсований запис, перебудова його лікує
    it.each([
      ["String", GAMMA],
      ["Number", COUNTED],
      ["periodic", INVOICE],
    ])(
      "case 14: the verification finds a spoiled registry of a %s object and the rebuild heals it to what the trigger wrote",
      async (_, object) => {
        await rolledBack(async (client) => {
          await written(client)
          const before = await snapshot(client, object)
          expect(before.length).toBeGreaterThan(1)
          expect(await verify(client, object)).toEqual([])
          const [{ row_id: keep }, { row_id: gone }] = (
            await client.query<{ row_id: string }>(
              "SELECT row_id::text FROM simetra.numbers WHERE object = $1 ORDER BY row_id",
              [object]
            )
          ).rows as [{ row_id: string }, { row_id: string }]
          const orphan = randomUUID()
          await client.query(
            "UPDATE simetra.numbers SET number = 'SPOILED', period = DATE '1999-01-01' WHERE object = $1 AND row_id = $2",
            [object, keep]
          )
          await client.query(
            "DELETE FROM simetra.numbers WHERE object = $1 AND row_id = $2",
            [object, gone]
          )
          await client.query(
            "INSERT INTO simetra.numbers (object, row_id, numerator, number, uniq) SELECT object, $2, numerator, 'ORPHAN', uniq FROM simetra.numbers WHERE object = $1 LIMIT 1",
            [object, orphan]
          )
          expect(await verify(client, object)).toEqual(
            [
              { object, row_id: gone, problem: "missing" },
              { object, row_id: keep, problem: "mismatch" },
              { object, row_id: orphan, problem: "orphan" },
            ].sort(
              (a, b) =>
                a.problem.localeCompare(b.problem) ||
                a.row_id.localeCompare(b.row_id)
            )
          )
          expect(await rebuild(client, object)).toBe(before.length)
          expect(await verify(client, object)).toEqual([])
          expect(await snapshot(client, object)).toEqual(before)
        })
      }
    )

    it("case 14: an unknown object is refused at render time by both, with no SQL", () => {
      const unknown = randomUUID()
      expect(() => renderNumbersVerify(built, unknown)).toThrow(/no numbering/)
      expect(() => renderNumbersRebuild(built, unknown)).toThrow(/no numbering/)
    })

    it("the verification without an object names the registry rows of an object that is not in the model", async () => {
      await rolledBack(async (client) => {
        const stray = randomUUID()
        const row = randomUUID()
        await client.query(
          "INSERT INTO simetra.numbers (object, row_id, numerator, number, uniq) VALUES ($1, $2, gen_random_uuid(), 'X', false)",
          [stray, row]
        )
        expect(
          (await verify(client)).filter((r) => r.object === stray)
        ).toEqual([{ object: stray, row_id: row, problem: "orphan" }])
      })
    })

    // Кейс 19: ручний номер із великим числом доводить автонумерацію до
    // переповнення; перезасів після виправлення номера повертає її
    it("case 19: a huge manual number overflows the automatic one; number_counter_reseed after fixing the number brings it back", async () => {
      await rolledBack(async (client) => {
        const big = (await insertCatalog(client, "manual", "999999999"))
          .rows[0]!
        expect(
          await attempt(
            client,
            "INSERT INTO public.manual (id, description) VALUES (gen_random_uuid(), 'x')"
          )
        ).toMatchObject({ code: "22023", message: "numbering.overflow" })
        await client.query("UPDATE public.manual SET code = $2 WHERE id = $1", [
          big.id,
          nine(7),
        ])
        // Лічильник стоїть на старому числі, доки його не перезасіяно
        expect(await counters(client, MANUAL)).toEqual([["", "999999999"]])
        const reseeded = await client.query<{ n: number }>(
          "SELECT simetra.number_counter_reseed($1) AS n",
          [MANUAL]
        )
        expect(reseeded.rows[0]!.n).toBe(1)
        expect(await counters(client, MANUAL)).toEqual([["", "7"]])
        expect(
          (await insertCatalog(client, "manual", null)).rows[0]!.code
        ).toBe(nine(8))
      })
    })

    it("number_counter_reseed reseeds each prefix and period of the key from the registry, the scope key is the unscoped one", async () => {
      await rolledBack(async (client) => {
        await insertCatalog(client, "manual", "AB0000012")
        await insertCatalog(client, "manual", "AB0000003")
        await insertCatalog(client, "manual", nine(5))
        // Без кінцевих цифр лічильника не просуває
        await insertCatalog(client, "manual", "NO-DIGITS")
        await client.query(
          "UPDATE simetra.number_counters SET last_value = 900 WHERE numerator = $1",
          [MANUAL]
        )
        await client.query("SELECT simetra.number_counter_reseed($1)", [MANUAL])
        expect(await counters(client, MANUAL)).toEqual([
          ["", "5"],
          ["AB", "12"],
        ])
        // Інший скоуп — інший ключ: рядків реєстру немає, лічильник не рухається
        const scoped = await client.query<{ n: number }>(
          "SELECT simetra.number_counter_reseed($1, gen_random_uuid()) AS n",
          [MANUAL]
        )
        expect(scoped.rows[0]!.n).toBe(0)
        expect(await counters(client, MANUAL)).toEqual([
          ["", "5"],
          ["AB", "12"],
        ])
      })
    })

    it("number_counter_reseed refuses a numerator that has neither a counter nor a number", async () => {
      await rolledBack(async (client) => {
        expect(
          await attempt(
            client,
            "SELECT simetra.number_counter_reseed(gen_random_uuid())"
          )
        ).toMatchObject({ code: "22023", message: "numbering.config" })
      })
    })

    // Перезасів під паралельним автоматичним записом не відкочує
    // лічильник під виданий номер. Транзакція A видала номер 2 і не
    // закомітила; перезасів чекає на замку таблиці лічильника, а після
    // коміту A бачить її номер. Без замка перезасів обчислив би максимум
    // 1 до коміту й після нього записав би 1 над виданим 2.
    it("I8: a reseed under a concurrent uncommitted automatic write does not roll the counter back below the issued number", async () => {
      const [writer, reseeder] = await Promise.all([connect(), connect()])
      const observer = await superuserClient(database)
      try {
        await insertCatalog(writer, "reseeded", null)
        await writer.query("BEGIN")
        const issued = (await insertCatalog(writer, "reseeded", null)).rows[0]!
        expect(issued.code).toBe(nine(2))
        await reseeder.query("BEGIN")
        const pid = (
          await reseeder.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid"
          )
        ).rows[0]!.pid
        const reseed = reseeder.query(
          "SELECT simetra.number_counter_reseed($1)",
          [RESEEDED]
        )
        await waitForLock(observer, pid)
        await writer.query("COMMIT")
        await reseed
        await reseeder.query("COMMIT")
        expect(await counters(observer, RESEEDED)).toEqual([["", "2"]])
        expect(
          (await insertCatalog(writer, "reseeded", null)).rows[0]!.code
        ).toBe(nine(3))
      } finally {
        await reseeder.query("ROLLBACK").catch(() => undefined)
        await observer.end()
      }
    })
  })

  // Видалення читає старий рядок: колонку ключа скинули з-під тригера, і
  // видалення відмовляє вголос, а не лишає запис реєстру без звільнення
  it("the registry trigger refuses a DELETE whose key column is gone, reading the old row", async () => {
    await rolledBack(async (client) => {
      const numerator = randomUUID()
      const object = randomUUID()
      await client.query("CREATE TABLE public.nm_del (id uuid, code text)")
      await client.query(
        `CREATE TRIGGER nm_del_t AFTER INSERT OR DELETE ON public.nm_del FOR EACH ROW EXECUTE FUNCTION simetra.number_registry('${object}', '${numerator}', 'String', '', 'UTC', 'code', '', '', 'id', 'false', 'u', 'text')`
      )
      await client.query(
        "INSERT INTO public.nm_del (id, code) VALUES (gen_random_uuid(), 'DEL')"
      )
      expect(await registryCount(client, object)).toBe(1)
      await client.query("ALTER TABLE public.nm_del DROP COLUMN id")
      expect(await attempt(client, "DELETE FROM public.nm_del")).toMatchObject({
        code: "22023",
        message: "numbering.config",
        table: "nm_del",
      })
      expect(await registryCount(client, object)).toBe(1)
    })
  })
})
