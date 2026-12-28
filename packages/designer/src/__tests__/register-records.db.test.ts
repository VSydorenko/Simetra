import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  PLATFORM_ROLES,
  PROVIDER_API_ROLES,
  catalogIndex,
  readResultFromWire,
  type Filter,
  type MetadataRef,
  type ReadGroups,
  type ServerReadQuery,
  type SessionClaims,
} from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import {
  REGION_WRITER_ID,
  ROLE_FILE,
  catalog,
  grant,
  objects,
  refAttribute,
  role,
  singletonRegisters,
  writableRegister,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { REPORT_WRITER_ID } from "../../../simetra/src/compiler/__tests__/fixtures/posting-k3"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { signUp } from "../../../simetra/test/support"
import {
  commandRefusal,
  seedMember,
  seedRuntimeActor,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
import {
  heldLogin,
  heldTarget,
  runtime,
  type Env,
} from "./tenant-creation.support"
import {
  hookRead,
  postingRuntimeFiles,
  wireRead,
} from "./posting-runtime.support"
import { guest } from "./read-anonymous.support"

/**
 * Читання записів незалежного регістра відомостей (джерело `records`) під RLS
 * користувача: сторінка, лічильник і групи трьома дверима (`runtime.read`,
 * пакет читання дроту, `ctx.read`), порядок за ключем запису з порожнім
 * виміром, регістри-одинаки. Зріз останніх (джерело `sliceLast`) періодичного
 * регістра: межа, ключ, видимість, групи, `EXECUTE`. DB, бо видимість рядків
 * вирішують політики таблиці регістра, а місце `NULL` у порядку й вибір
 * останнього запису ключа — Postgres. Засів один на файл і кейси його не
 * змінюють: очікування — літерали з нього.
 */

const NOTES = { kind: "InformationRegister", name: "RegionNotes" } as const
const ORG_BANNER = { kind: "InformationRegister", name: "OrgBanner" } as const
const GLOBAL_BANNER = {
  kind: "InformationRegister",
  name: "GlobalBanner",
} as const

const OPEN_HOURS = { kind: "InformationRegister", name: "OpenHours" } as const
const REGION_RATES = {
  kind: "InformationRegister",
  name: "RegionRates",
} as const
const HOLDER_RATES = {
  kind: "InformationRegister",
  name: "HolderRates",
} as const
const HOUSE_RATE = { kind: "InformationRegister", name: "HouseRate" } as const
const PRICE_BOOK = { kind: "InformationRegister", name: "PriceBook" } as const

const RECORDS_READER_ID = uuid(9985)
const GLOBAL_BANNER_READER_ID = uuid(9986)
const RATES_READER_ID = uuid(99100)
const RATES_REGION_READER_ID = uuid(99101)

/**
 * `RegionNotes` з другим виміром і числовим ресурсом: кілька записів на
 * регіон, кілька — з порожнім регіоном, і сума для груп. Ролі читання без
 * обсягу виміру: на них видно, що прихований запис справді є.
 */
const recordsLayer = (): Layer => ({
  "information-registers/RegionNotes/RegionNotes.meta.json": {
    dimensions: [
      refAttribute(6731, "region", "region_id", {
        kind: "Catalog",
        name: "Region",
      }),
      {
        id: uuid(9987),
        name: "topic",
        physicalName: "topic",
        type: "String",
        length: 50,
      },
    ],
    resources: [
      {
        id: uuid(9988),
        name: "amount",
        physicalName: "amount",
        type: "Numeric",
        precision: 10,
        scale: 2,
      },
    ],
  },
  [ROLE_FILE("RecordsReader")]: role(
    RECORDS_READER_ID,
    "RecordsReader",
    { scopeKind: "org" },
    {
      grants: [
        grant(
          objects(
            ["InformationRegister", "RegionNotes"],
            ["InformationRegister", "OrgBanner"],
            ["InformationRegister", "PriceBook"]
          ),
          ["read"],
          "any"
        ),
      ],
    }
  ),
  [ROLE_FILE("GlobalBannerReader")]: role(
    GLOBAL_BANNER_READER_ID,
    "GlobalBannerReader",
    "global",
    { grants: [grant([GLOBAL_BANNER], ["read"], "any")] }
  ),
})

/**
 * Регістр, відкритий гостям. Закрита пара йому — `GlobalBanner`: той самий
 * вид без скоупу, але без `publicRead`.
 */
const guestLayer = (): Layer => ({
  "information-registers/OpenHours/OpenHours.meta.json": {
    id: uuid(9989),
    kind: "InformationRegister",
    name: "OpenHours",
    physicalName: "open_hours",
    kindLabel: "open_hours",
    scope: "none",
    publicRead: "anon",
    dimensions: [
      {
        id: uuid(9990),
        name: "day",
        physicalName: "day",
        type: "String",
        length: 10,
      },
    ],
    resources: [
      {
        id: uuid(9991),
        name: "hours",
        physicalName: "hours",
        type: "String",
        length: 20,
      },
    ],
  },
})

/**
 * Періодичні регістри зі зрізом останніх: `RegionRates` — вимір доступу
 * `region` і другий вимір, обидва бувають порожні; `HolderRates` —
 * вимір-пара; `HouseRate` — без скоупу й вимірів, тож ключ зрізу порожній, і
 * відкритий гостям: на ньому видно, що `EXECUTE` гостя залежить від права
 * читання. Два читачі `RegionRates`: з обсягом виміру й без нього.
 */
const slicesLayer = (): Layer => {
  const register = (
    n: number,
    name: string,
    table: string,
    rest: Record<string, unknown>
  ) => ({
    [`information-registers/${name}/${name}.meta.json`]: {
      id: uuid(n),
      kind: "InformationRegister",
      name,
      physicalName: table,
      kindLabel: table,
      periodicity: "Day",
      resources: [
        {
          id: uuid(n + 1),
          name: "amount",
          physicalName: "amount",
          type: "Numeric",
          precision: 10,
          scale: 2,
        },
      ],
      ...rest,
    },
  })
  return {
    ...register(99110, "RegionRates", "region_rates", {
      scope: "org",
      access: [{ attribute: "region", dimension: "region" }],
      dimensions: [
        refAttribute(99112, "region", "region_id", {
          kind: "Catalog",
          name: "Region",
        }),
        {
          id: uuid(99113),
          name: "topic",
          physicalName: "topic",
          type: "String",
          length: 50,
        },
      ],
    }),
    ...register(99120, "HolderRates", "holder_rates", {
      scope: "org",
      dimensions: [
        {
          id: uuid(99122),
          name: "holder",
          physicalName: "holder",
          type: "Ref",
          allowedTypes: objects(["Catalog", "OrgMember"], ["Catalog", "Org2"]),
        },
      ],
    }),
    // Мітки `org_member` і `org2` стоять у різному порядку під `"C"` і під
    // ICU-колляцією бази.
    "catalogs/Org2/Org2.meta.json": catalog(uuid(99125), "Org2", "org2"),
    ...register(99130, "HouseRate", "house_rate", {
      scope: "none",
      publicRead: "anon",
    }),
    [ROLE_FILE("RatesReader")]: role(
      RATES_READER_ID,
      "RatesReader",
      { scopeKind: "org" },
      { grants: [grant([REGION_RATES, HOLDER_RATES], ["read"], "any")] }
    ),
    [ROLE_FILE("RatesRegionReader")]: role(
      RATES_REGION_READER_ID,
      "RatesRegionReader",
      { scopeKind: "org" },
      { grants: [grant([REGION_RATES], ["read"], { dimension: "region" })] }
    ),
  }
}

/**
 * Періодичний регістр для порядку сторінки: вимір-пара, число й перерахування,
 * які бувають порожні. Мітки перерахування стоять проти порядку значень, тож
 * порядок за міткою дав би іншу сторінку. `note` називає запис.
 */
const priceBookLayer = (): Layer => ({
  "enumerations/PriceGrade/PriceGrade.meta.json": {
    id: uuid(99140),
    kind: "Enumeration",
    name: "PriceGrade",
    physicalName: "price_grade",
    values: [
      { id: uuid(99141), name: "Low", physicalName: "z_low" },
      { id: uuid(99142), name: "Middle", physicalName: "m_middle" },
      { id: uuid(99143), name: "High", physicalName: "a_high" },
    ],
  },
  "information-registers/PriceBook/PriceBook.meta.json": {
    id: uuid(99144),
    kind: "InformationRegister",
    name: "PriceBook",
    physicalName: "price_book",
    kindLabel: "price_book",
    scope: "org",
    periodicity: "Day",
    dimensions: [
      {
        id: uuid(99145),
        name: "holder",
        physicalName: "holder",
        type: "Ref",
        allowedTypes: objects(["Catalog", "OrgMember"], ["Catalog", "Org2"]),
      },
    ],
    resources: [
      {
        id: uuid(99146),
        name: "amount",
        physicalName: "amount",
        type: "Numeric",
        precision: 10,
        scale: 2,
      },
      refAttribute(99147, "grade", "grade", {
        kind: "Enumeration",
        name: "PriceGrade",
      }),
      { id: uuid(99148), name: "note", physicalName: "note", type: "Text" },
    ],
  },
})

// Сталі id: порядок сторінки — літерал, а не сортування в тесті.
const SHOWN = uuid(101)
const HIDDEN = uuid(102)
const FOREIGN = uuid(103)
const FIRST = uuid(104)
const SECOND = uuid(105)

type Key = [region: string | null, topic: string | null]
type Note = [...Key, amount: number]

const TENANT_NOTES: Note[] = [
  [SHOWN, "a", 1],
  [SHOWN, "b", 2],
  [HIDDEN, "a", 10],
  [null, "a", 100],
]
const FOREIGN_NOTES: Note[] = [[FOREIGN, "a", 1000]]
// Порядок вставки — зворотний до ключа, тож читання без порядку його видає.
const PAGED_NOTES: Note[] = [
  [null, null, 6],
  [null, "b", 5],
  [null, "a", 4],
  [SECOND, "a", 3],
  [FIRST, null, 2],
  [FIRST, "a", 1],
]

/** Початок дня березня в тому вигляді, у якому його віддає читання. */
const day = (n: number) => `2026-03-0${n}T00:00:00.000000Z`

type Rate = [...Key, day: number, amount: number]

// `HIDDEN` має новіші записи, ніж `SHOWN`, а чужий тенант — новіші за обидва,
// і той самий порожній ключ виміру: зріз, що змішав би ключі чи тенантів,
// віддав би іншу суму.
const TENANT_RATES: Rate[] = [
  [SHOWN, "a", 1, 1],
  [SHOWN, "a", 2, 2],
  [SHOWN, "a", 3, 3],
  [SHOWN, "b", 1, 4],
  [HIDDEN, "a", 1, 10],
  [HIDDEN, "a", 4, 40],
  [HIDDEN, "a", 5, 50],
  [null, "a", 1, 100],
  [null, "a", 2, 200],
  [null, null, 2, 300],
]
const FOREIGN_RATES: Rate[] = [
  [FOREIGN, "a", 2, 1000],
  [FOREIGN, "a", 6, 2000],
  [null, "a", 6, 4000],
]
/** Одне значення id під двома мітками пари — два ключі. */
const TWIN = uuid(106)
const HOLDER_NOTES: [type: string, day: number, amount: number][] = [
  ["org2", 1, 1],
  ["org2", 3, 3],
  ["org_member", 1, 10],
  ["org_member", 2, 20],
]
const HOUSE_NOTES: [day: number, amount: number][] = [
  [1, 1],
  [3, 3],
  [2, 2],
]

type Price = [
  note: string,
  holder: string | null,
  day: number,
  amount: number | null,
  grade: string | null,
]
// Порядок вставки не збігається з жодним порядком сторінки; у кожної колонки
// порядку є рівні й порожні значення, а 9 і 10 текстом стали б навпаки.
const TENANT_PRICES: Price[] = [
  ["a", "org_member", 2, 10, "a_high"],
  ["b", null, 3, null, "z_low"],
  ["c", "org2", 1, 9, null],
  ["d", "org_member", 1, 9, "m_middle"],
  ["e", "org2", 3, 10, "z_low"],
  ["f", null, 1, 5, "m_middle"],
  ["g", "org_member", 3, null, null],
  ["h", "org2", 2, 5, "a_high"],
  ["i", null, 2, 100, "z_low"],
]
const FOREIGN_PRICES: Price[] = [
  ["foreign", "org2", 1, 7, "m_middle"],
  ["foreign late", null, 9, 1000, "a_high"],
]
/** Рядок на мільйон байтів: у бюджет відповіді 4 МіБ вміщуються чотири. */
const WIDE_NOTE_BYTES = 1_000_000

/**
 * Записи власником: команди запису регістра платформа ще не має. Мутація
 * кейсів видимості — вимкнути тут RLS на `region_notes`, гранти лишити.
 */
async function seedRecords(
  owner: pg.Client,
  orgs: { org: string; other: string; paged: string }
): Promise<void> {
  for (const [id, org] of [
    [SHOWN, orgs.org],
    [HIDDEN, orgs.org],
    [FOREIGN, orgs.other],
    [FIRST, orgs.paged],
    [SECOND, orgs.paged],
  ])
    await owner.query(
      "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
      [id, org]
    )
  for (const [org, notes] of [
    [orgs.org, TENANT_NOTES],
    [orgs.other, FOREIGN_NOTES],
    [orgs.paged, PAGED_NOTES],
  ] as const)
    for (const [region, topic, amount] of notes)
      await owner.query(
        "INSERT INTO public.region_notes (org_id, region_id, topic, amount) VALUES ($1, $2, $3, $4)",
        [org, region, topic, amount]
      )
  await owner.query(
    "INSERT INTO public.org_banner (org_id, text) VALUES ($1, 'ours'), ($2, 'theirs')",
    [orgs.org, orgs.other]
  )
  await owner.query("INSERT INTO public.global_banner (text) VALUES ('all')")
  await owner.query(
    "INSERT INTO public.open_hours (day, hours) VALUES ('tue', '10-18'), ('mon', '9-17')"
  )
  await seedRates(owner, orgs)
  await seedPrices(owner, orgs)
}

async function seedPrices(
  owner: pg.Client,
  orgs: { org: string; other: string; paged: string }
): Promise<void> {
  for (const [org, prices] of [
    [orgs.org, TENANT_PRICES],
    [orgs.other, FOREIGN_PRICES],
  ] as const)
    for (const [note, holder, at, amount, grade] of prices)
      await owner.query(
        "INSERT INTO public.price_book (org_id, holder_type, holder_id, period, amount, grade, note) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [org, holder, holder && TWIN, day(at), amount, grade, note]
      )
  await owner.query(
    `INSERT INTO public.price_book (org_id, period, amount, note)
     SELECT $1, $2::timestamptz + n * interval '1 day', n, repeat('x', $3)
       FROM generate_series(1, 6) n`,
    [orgs.paged, day(1), WIDE_NOTE_BYTES]
  )
}

/**
 * Записи періодичних регістрів. Мутація кейсів видимості зрізу — вимкнути тут
 * RLS на `region_rates`, гранти лишити.
 */
async function seedRates(
  owner: pg.Client,
  orgs: { org: string; other: string }
): Promise<void> {
  for (const [org, rates] of [
    [orgs.org, TENANT_RATES],
    [orgs.other, FOREIGN_RATES],
  ] as const)
    for (const [region, topic, at, amount] of rates)
      await owner.query(
        "INSERT INTO public.region_rates (org_id, region_id, topic, period, amount) VALUES ($1, $2, $3, $4, $5)",
        [org, region, topic, day(at), amount]
      )
  for (const [type, at, amount] of HOLDER_NOTES)
    await owner.query(
      "INSERT INTO public.holder_rates (org_id, holder_type, holder_id, period, amount) VALUES ($1, $2, $3, $4, $5)",
      [orgs.org, type, TWIN, day(at), amount]
    )
  for (const [at, amount] of HOUSE_NOTES)
    await owner.query(
      "INSERT INTO public.house_rate (period, amount) VALUES ($1, $2)",
      [day(at), amount]
    )
}

/**
 * Актори: `narrow` — читач тенанта `org` лише з обсягом виміру (членство в
 * регіоні `SHOWN`), `full` — читач того самого тенанта без обсягу, `foreign` —
 * такий самий читач тенанта `other`, `pager` — тенанта `paged`, `everywhere` —
 * глобальний читач `GlobalBanner`. Перші троє пишуть звіти: `ctx.read` іде з
 * хука запису.
 */
const target = heldTarget(
  () =>
    postingRuntimeFiles(
      writableRegister(),
      singletonRegisters(),
      recordsLayer(),
      guestLayer(),
      slicesLayer(),
      priceBookLayer()
    ),
  async (owner) => {
    const full = await seedRuntimeActor(owner, [
      RECORDS_READER_ID,
      RATES_READER_ID,
      REPORT_WRITER_ID,
    ])
    const narrow = await seedMember(
      owner,
      [full.org],
      [REGION_WRITER_ID, RATES_REGION_READER_ID, REPORT_WRITER_ID]
    )
    const foreign = await seedRuntimeActor(owner, [
      RECORDS_READER_ID,
      RATES_READER_ID,
      REPORT_WRITER_ID,
    ])
    const pager = await seedRuntimeActor(owner, [RECORDS_READER_ID])
    const orgs = { org: full.org, other: foreign.org, paged: pager.org }
    await seedRecords(owner, orgs)
    let everywhere = ""
    await seedUnderMaintenance(owner, async () => {
      await owner.query(
        "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
        [full.org, narrow.members[0], SHOWN]
      )
      everywhere = await signUp(owner)
      await owner.query(
        "INSERT INTO public.global_role_assignments (id, subject, archetype) VALUES ($1, $2, $3)",
        [randomUUID(), everywhere, GLOBAL_BANNER_READER_ID]
      )
    })
    return {
      ...orgs,
      full: full.user,
      narrow: narrow.user,
      foreign: foreign.user,
      pager: pager.user,
      everywhere,
    }
  },
  ["rights.scope-kind-unread"]
)
let url = ""
const login = heldLogin(() => url, "register_records")
let env: Env
let rt: CommandRuntime

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  rt = await runtime(env, fromPgPool(env.direct))
}, 120_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

type Actor = "full" | "narrow" | "foreign" | "pager" | "everywhere"
const as = (name: Actor) => sessionOf(env.users[name]!)

/** Кількість записів таблиці в базі — власником, повз RLS. */
const seeded = async (table: string) =>
  (
    await env.owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.${table}`
    )
  ).rows[0]!.n

const amountOf = (n: number) => n.toFixed(2)
/** Рядки сторінки `RegionNotes` тенанта в логічній формі. */
const rowsOf = (org: string, notes: readonly Note[]) =>
  notes.map(([region, topic, amount]) => ({
    org: env.users[org],
    region,
    topic,
    amount: amountOf(amount),
  }))

// --- видимість ---------------------------------------------------------------

/** Сторінка, лічильник і групи за регіоном — без фільтра, тож ріже лише RLS. */
const FORMS: ServerReadQuery[] = [
  { register: NOTES, source: "records", limit: 200 },
  { register: NOTES, source: "records", count: true },
  {
    register: NOTES,
    source: "records",
    groupBy: [{ attribute: "region" }],
    sum: ["amount"],
  },
]

const DOORS: [
  door: string,
  read: (actor: Actor, org: string) => Promise<unknown[]>,
][] = [
  [
    "runtime.read",
    (actor) => Promise.all(FORMS.map((query) => rt.read(as(actor), query))),
  ],
  [
    "the wire read batch",
    async (actor) => {
      const index = catalogIndex(env.catalog.objects, env.catalog.registers)
      const items = await wireRead(env, rt, as(actor), FORMS)
      expect(items.map((item) => item.ok)).toEqual([true, true, true])
      return items.map((item, i) =>
        readResultFromWire(index, FORMS[i]!, item.value)
      )
    },
  ],
  [
    "ctx.read in a hook",
    (actor, org) => hookRead(env, as(actor), env.users[org]!, FORMS),
  ],
]

/** Групи порядку не мають: за сумою, яка в засіві зростає за регіонами. */
const byAmount = ({ groups }: ReadGroups) =>
  [...groups].sort((a, b) => Number(a.sum!.amount) - Number(b.sum!.amount))

describe("records under the user's RLS", () => {
  it.each(DOORS)(
    "%s: a page, a count and groups hold only the records of the tenant and of the dimension value",
    async (_door, read) => {
      expect(await seeded("region_notes")).toBe(11)
      const expected: [Actor, string, Note[], unknown[]][] = [
        [
          "narrow",
          "org",
          [
            [SHOWN, "a", 1],
            [SHOWN, "b", 2],
          ],
          [{ key: { region: SHOWN }, count: 2, sum: { amount: "3.00" } }],
        ],
        [
          "full",
          "org",
          [
            [SHOWN, "a", 1],
            [SHOWN, "b", 2],
            [HIDDEN, "a", 10],
            [null, "a", 100],
          ],
          [
            { key: { region: SHOWN }, count: 2, sum: { amount: "3.00" } },
            { key: { region: HIDDEN }, count: 1, sum: { amount: "10.00" } },
            { key: { region: null }, count: 1, sum: { amount: "100.00" } },
          ],
        ],
        [
          "foreign",
          "other",
          [[FOREIGN, "a", 1000]],
          [{ key: { region: FOREIGN }, count: 1, sum: { amount: "1000.00" } }],
        ],
      ]
      for (const [actor, org, notes, groups] of expected) {
        const [page, count, grouped] = await read(actor, org)
        expect.soft(page, `${actor} page`).toEqual({ rows: rowsOf(org, notes) })
        expect.soft(count, `${actor} count`).toEqual({ count: notes.length })
        expect
          .soft(byAmount(grouped as ReadGroups), `${actor} groups`)
          .toEqual(groups)
      }
    }
  )
})

// --- ключ з порожнім виміром ---------------------------------------------------

describe("records with an empty dimension", () => {
  const paged = async (
    query: { where?: Filter; offset?: number },
    limit = 200
  ) =>
    (
      (await rt.read(as("pager"), {
        register: NOTES,
        source: "records",
        ...query,
        limit,
      })) as { rows: Record<string, unknown>[] }
    ).rows

  // Мутація: `sourceOrder` не додає колонок ключа.
  it("two pages follow the record key, an empty dimension last", async () => {
    expect(await seeded("region_notes")).toBe(11)
    expect(await paged({ offset: 0 }, 3)).toEqual(
      rowsOf("paged", [
        [FIRST, "a", 1],
        [FIRST, null, 2],
        [SECOND, "a", 3],
      ])
    )
    expect(await paged({ offset: 3 }, 3)).toEqual(
      rowsOf("paged", [
        [null, "a", 4],
        [null, "b", 5],
        [null, null, 6],
      ])
    )
  })

  it("isNull on a dimension reads exactly the records with that dimension empty", async () => {
    expect(await seeded("region_notes")).toBe(11)
    expect(
      await paged({ where: { attribute: "region", op: "isNull" } })
    ).toEqual(
      rowsOf("paged", [
        [null, "a", 4],
        [null, "b", 5],
        [null, null, 6],
      ])
    )
  })
})

// --- порядок сторінки ----------------------------------------------------------

describe("the order of a page", () => {
  type Order = NonNullable<
    Extract<ServerReadQuery, { register: unknown; limit: number }>["orderBy"]
  >
  const KEY = "holder_type, holder_id, period"
  // Місця значень перерахування — літерали тесту, а не вираз сервера.
  const PLACE =
    "CASE grade WHEN 'z_low' THEN 1 WHEN 'm_middle' THEN 2 WHEN 'a_high' THEN 3 END"
  const ORDERS: [string, Order | undefined, string][] = [
    ["the key with a pair", undefined, KEY],
    [
      "the period",
      [{ attribute: "period", direction: "desc" }],
      `period DESC, ${KEY}`,
    ],
    [
      "a resource",
      [{ attribute: "amount", direction: "asc" }],
      `amount, ${KEY}`,
    ],
    [
      "a resource, empty first",
      [{ attribute: "amount", direction: "desc", nulls: "first" }],
      `amount DESC NULLS FIRST, ${KEY}`,
    ],
    [
      "an enumeration",
      [{ attribute: "grade", direction: "asc" }],
      `${PLACE}, ${KEY}`,
    ],
    [
      "an enumeration, empty last",
      [
        { attribute: "grade", direction: "desc", nulls: "last" },
        { attribute: "amount", direction: "asc" },
      ],
      `${PLACE} DESC NULLS LAST, amount, ${KEY}`,
    ],
  ]
  const SOURCES = [
    ["records", "records", "public.price_book"],
    [
      "sliceLast",
      { virtualTable: "sliceLast" },
      `(SELECT DISTINCT ON (holder_type, holder_id) * FROM public.price_book
         WHERE org_id = $1 ORDER BY holder_type, holder_id, period DESC)`,
    ],
  ] as const

  // DB, бо місце порожнього, рівні значення й колляцію мітки пари вирішує
  // Postgres. Мутації: `OFFSET` зовні замість усередині; порядок лише зовні.
  it.each(
    SOURCES.flatMap(([name, source, table]) =>
      ORDERS.map(
        ([order, orderBy, sql]) =>
          [`${name} by ${order}`, source, orderBy, table, sql] as const
      )
    )
  )(
    "%s: a page and a page at an offset hold the rows of a direct ORDER BY",
    async (_name, source, orderBy, table, sql) => {
      const { rows } = await env.owner.query<{ note: string }>(
        `SELECT note FROM ${table} p WHERE org_id = $1 ORDER BY ${sql}`,
        [env.users.org]
      )
      const expected = rows.map((r) => r.note)
      expect(expected).toHaveLength(source === "records" ? 9 : 3)
      const notes = async (limit: number, offset?: number) =>
        (
          (await rt.read(as("full"), {
            register: PRICE_BOOK,
            source,
            ...(orderBy === undefined ? {} : { orderBy }),
            ...(offset === undefined ? {} : { offset }),
            limit,
          })) as { rows: Record<string, unknown>[] }
        ).rows.map((r) => r.note)
      expect(await notes(200)).toEqual(expected)
      expect(await notes(4)).toEqual(expected.slice(0, 4))
      expect(await notes(4, 1)).toEqual(expected.slice(1, 5))
    }
  )

  // Екран регістра звужує вибраним скоупом: умова на службову колонку носія.
  it.each([
    ["records", "records", 9],
    ["sliceLast", { virtualTable: "sliceLast" }, 3],
  ] as const)(
    "%s: a condition on the scope carrier narrows the rows",
    async (_name, source, count) => {
      const rowsOf = async (scope: string) =>
        (
          (await rt.read(as("full"), {
            register: PRICE_BOOK,
            source,
            where: { attribute: "org", op: "eq", value: scope },
            limit: 200,
          })) as { rows: unknown[] }
        ).rows
      expect(await rowsOf(env.users.org)).toHaveLength(count)
      expect(await rowsOf(randomUUID())).toEqual([])
    }
  )

  // Приховані записи більші за видимі: межа, взята до RLS, лишила б сторінку
  // порожньою.
  it("records hidden by RLS neither come nor take a place of the page", async () => {
    const amounts = async (actor: Actor) =>
      (
        (await rt.read(as(actor), {
          register: REGION_RATES,
          source: "records",
          orderBy: [{ attribute: "amount", direction: "desc" }],
          limit: 2,
        })) as { rows: Record<string, unknown>[] }
      ).rows.map((r) => r.amount)
    expect(await amounts("full")).toEqual(["300.00", "200.00"])
    expect(await amounts("narrow")).toEqual(["4.00", "3.00"])
  })

  // Право на колонку каталогу регістр не звужує; таблиця може мати колонку поза
  // каталогом, якої читач не бачить. Мутація: `t.*` у підзапиті.
  it("a column outside the catalog without the right to read it does not refuse the page", async () => {
    const reader = PROVIDER_API_ROLES.user
    try {
      await env.owner.query(
        `ALTER TABLE public.open_hours ADD COLUMN secret text DEFAULT 'hidden';
         REVOKE SELECT ON public.open_hours FROM "${reader}";
         GRANT SELECT (day, hours) ON public.open_hours TO "${reader}"`
      )
      const { rows } = await env.owner.query(
        "SELECT has_column_privilege($1, 'public.open_hours', 'secret', 'SELECT') AS secret, has_column_privilege($1, 'public.open_hours', 'day', 'SELECT') AS day",
        [reader]
      )
      expect(rows).toEqual([{ secret: false, day: true }])
      expect(
        await rt.read(as("everywhere"), {
          register: OPEN_HOURS,
          source: "records",
          limit: 10,
        })
      ).toEqual({
        rows: [
          { day: "mon", hours: "9-17" },
          { day: "tue", hours: "10-18" },
        ],
      })
    } finally {
      await env.owner.query(
        `ALTER TABLE public.open_hours DROP COLUMN IF EXISTS secret;
         GRANT SELECT ON public.open_hours TO "${reader}"`
      )
    }
  })

  it("the response budget cuts the page to the first rows of its order", async () => {
    const [item] = await wireRead(env, rt, as("pager"), [
      {
        register: PRICE_BOOK,
        source: "records",
        orderBy: [{ attribute: "amount", direction: "desc" }],
        limit: 200,
      },
    ])
    expect(item!.ok).toBe(true)
    const { rows, more } = item!.value as {
      rows: Record<string, unknown>[]
      more?: true
    }
    expect(rows.map((r) => r.amount)).toEqual(["6.00", "5.00", "4.00", "3.00"])
    expect(more).toBe(true)
  })
})

// --- одинаки -----------------------------------------------------------------

describe("records of a singleton register", () => {
  it("a scoped singleton: the one row of the tenant, without the service column", async () => {
    expect(await seeded("org_banner")).toBe(2)
    expect(
      await rt.read(as("full"), {
        register: ORG_BANNER,
        source: "records",
        limit: 10,
      })
    ).toEqual({ rows: [{ org: env.users.org, text: "ours" }] })
  })

  // Службова колонка в таблиці є — інакше її відсутність у рядку нічого не каже.
  it("an unscoped singleton: the one row, without its column singleton", async () => {
    const { rows } = await env.owner.query("SELECT * FROM public.global_banner")
    expect(rows).toEqual([{ singleton: true, text: "all" }])
    expect(
      await rt.read(as("everywhere"), {
        register: GLOBAL_BANNER,
        source: "records",
        limit: 10,
      })
    ).toEqual({ rows: [{ text: "all" }] })
  })

  it("a filter by singleton is refused", async () => {
    expect(await seeded("global_banner")).toBe(1)
    expect(
      await commandRefusal(
        rt.read(as("everywhere"), {
          register: GLOBAL_BANNER,
          source: "records",
          where: { attribute: "singleton", op: "eq", value: true },
          limit: 10,
        })
      )
    ).toEqual({
      code: "command.invalid",
      object: GLOBAL_BANNER,
      path: "where.attribute",
      pathKind: "structural",
    })
  })
})

// --- гість -------------------------------------------------------------------

describe("records under the guest role", () => {
  // Рядки двох таблиць гостю відкриває чи закриває лише їхній `publicRead`.
  // Мутація: `publicRead: "anon"` у `GlobalBanner`.
  it("a guest reads a page and a count of the register open to guests and is refused the other", async () => {
    expect(await seeded("open_hours")).toBe(2)
    expect(await seeded("global_banner")).toBe(1)
    const forms = (register: MetadataRef): ServerReadQuery[] => [
      { register, source: "records", limit: 10 },
      { register, source: "records", count: true },
    ]
    const open = [
      {
        rows: [
          { day: "mon", hours: "9-17" },
          { day: "tue", hours: "10-18" },
        ],
      },
      { count: 2 },
    ]
    const read = (session: SessionClaims, register: MetadataRef) =>
      Promise.all(forms(register).map((query) => rt.read(session, query)))

    // Закритий регістр не порожній: користувач з правом його рядок бачить.
    expect(await read(as("everywhere"), OPEN_HOURS)).toEqual(open)
    expect(await read(as("everywhere"), GLOBAL_BANNER)).toEqual([
      { rows: [{ text: "all" }] },
      { count: 1 },
    ])

    expect(await read(guest(true), OPEN_HOURS)).toEqual(open)
    for (const query of forms(GLOBAL_BANNER))
      expect(await commandRefusal(rt.read(guest(true), query))).toEqual({
        code: "command.forbidden",
        reason: "rls",
        object: GLOBAL_BANNER,
      })
  })
})

// --- зріз останніх -------------------------------------------------------------

describe("slice of the last records", () => {
  /** Рядки зрізу на початок дня `at`; без нього — без моменту. */
  const sliced = async (
    actor: Actor,
    register: MetadataRef,
    { at, where }: { at?: number; where?: Filter } = {}
  ) =>
    (
      (await rt.read(as(actor), {
        register,
        source: {
          virtualTable: "sliceLast",
          ...(at === undefined ? {} : { at: day(at) }),
        },
        ...(where === undefined ? {} : { where }),
        limit: 200,
      })) as { rows: Record<string, unknown>[] }
    ).rows
  const ratesOf = (org: string, rates: readonly Rate[]) =>
    rates.map(([region, topic, at, amount]) => ({
      org: env.users[org],
      region,
      topic,
      period: day(at),
      amount: amountOf(amount),
    }))
  const inRegions = (...regions: string[]): Filter => ({
    attribute: "region",
    op: "in",
    value: regions,
  })

  // Мутації: `<` замість `<=`; умова `region_id IS NOT NULL` у тілі.
  it("a record at the moment is in the slice, a later one is not; an empty dimension is its own key", async () => {
    expect(await seeded("region_rates")).toBe(13)
    expect(await sliced("full", REGION_RATES, { at: 2 })).toEqual(
      ratesOf("org", [
        [SHOWN, "a", 2, 2],
        [SHOWN, "b", 1, 4],
        [HIDDEN, "a", 1, 10],
        [null, "a", 2, 200],
        [null, null, 2, 300],
      ])
    )
  })

  it("one query with in reads the records of several keys at one moment", async () => {
    expect(await seeded("region_rates")).toBe(13)
    expect(
      await sliced("full", REGION_RATES, {
        at: 4,
        where: inRegions(SHOWN, HIDDEN),
      })
    ).toEqual(
      ratesOf("org", [
        [SHOWN, "a", 3, 3],
        [SHOWN, "b", 1, 4],
        [HIDDEN, "a", 4, 40],
      ])
    )
  })

  // Без умови за скоупом: він входить у ключ, тож умова за своїм тенантом
  // сховала б чужі рядки й без RLS. Мутація: вимкнути RLS на `region_rates`.
  it("without a moment: the newest record of each key of the tenant, no key of another tenant", async () => {
    expect(await seeded("region_rates")).toBe(13)
    expect(await sliced("full", REGION_RATES)).toEqual(
      ratesOf("org", [
        [SHOWN, "a", 3, 3],
        [SHOWN, "b", 1, 4],
        [HIDDEN, "a", 5, 50],
        [null, "a", 2, 200],
        [null, null, 2, 300],
      ])
    )
    expect(await sliced("foreign", REGION_RATES)).toEqual(
      ratesOf("other", [
        [FOREIGN, "a", 6, 2000],
        [null, "a", 6, 4000],
      ])
    )
  })

  // Мутація: вимкнути RLS на `region_rates`.
  it("a reader of one dimension value gets only its key of the two it names", async () => {
    const where = inRegions(SHOWN, HIDDEN)
    // Повний читач того самого запиту бачить обидва: другий ключ є.
    expect(await sliced("full", REGION_RATES, { where })).toEqual(
      ratesOf("org", [
        [SHOWN, "a", 3, 3],
        [SHOWN, "b", 1, 4],
        [HIDDEN, "a", 5, 50],
      ])
    )
    expect(await sliced("narrow", REGION_RATES, { where })).toEqual(
      ratesOf("org", [
        [SHOWN, "a", 3, 3],
        [SHOWN, "b", 1, 4],
      ])
    )
  })

  // Мутація: ключ `DISTINCT ON` без виміру `region`.
  it("newer records of a hidden key do not displace the record of a visible one", async () => {
    // Ключ `HIDDEN, a` новіший за `SHOWN, a` на обидва моменти.
    expect(
      await sliced("full", REGION_RATES, { at: 5, where: inRegions(HIDDEN) })
    ).toEqual(ratesOf("org", [[HIDDEN, "a", 5, 50]]))
    for (const at of [5, undefined])
      expect(await sliced("narrow", REGION_RATES, { at }), `at ${at}`).toEqual(
        ratesOf("org", [
          [SHOWN, "a", 3, 3],
          [SHOWN, "b", 1, 4],
        ])
      )
    expect(await sliced("full", REGION_RATES, { at: 5 })).toEqual(
      ratesOf("org", [
        [SHOWN, "a", 3, 3],
        [SHOWN, "b", 1, 4],
        [HIDDEN, "a", 5, 50],
        [null, "a", 2, 200],
        [null, null, 2, 300],
      ])
    )
  })

  // Мутація: порожній ключ без `LIMIT 1`.
  it("an empty key: one record, the newest or the one in force at the moment", async () => {
    expect(await seeded("house_rate")).toBe(3)
    const { key } = env.catalog.registers!.find((r) => r.name === "HouseRate")!
      .virtualTables[0]!
    expect(key).toEqual([])
    expect(await sliced("everywhere", HOUSE_RATE)).toEqual([
      { period: day(3), amount: "3.00" },
    ])
    expect(await sliced("everywhere", HOUSE_RATE, { at: 2 })).toEqual([
      { period: day(2), amount: "2.00" },
    ])
  })

  // Мутація: ключ без колонки мітки.
  it("a pair dimension: one id under two labels is two keys", async () => {
    expect(await seeded("holder_rates")).toBe(4)
    const holder = (name: string) => ({ type: `Catalog.${name}`, id: TWIN })
    const row = (name: string, at: number, amount: number) => ({
      org: env.users.org,
      holder: holder(name),
      period: day(at),
      amount: amountOf(amount),
    })
    // Порядок міток — побайтовий, як у таблиці, а не за колляцією бази.
    expect(await sliced("full", HOLDER_RATES)).toEqual([
      row("Org2", 3, 3),
      row("OrgMember", 2, 20),
    ])
    expect(
      await sliced("full", HOLDER_RATES, {
        at: 1,
        where: {
          attribute: "holder",
          op: "eq",
          value: holder("Org2"),
        },
      })
    ).toEqual([row("Org2", 1, 1)])
  })

  it("groups and a count over the slice equal its page", async () => {
    expect(await seeded("region_rates")).toBe(13)
    const source = { virtualTable: "sliceLast", at: day(4) } as const
    const page = await sliced("full", REGION_RATES, { at: 4 })
    const groups = byAmount(
      (await rt.read(as("full"), {
        register: REGION_RATES,
        source,
        groupBy: [{ attribute: "region" }],
        sum: ["amount"],
      })) as ReadGroups
    )
    expect(groups).toEqual([
      { key: { region: SHOWN }, count: 2, sum: { amount: "7.00" } },
      { key: { region: HIDDEN }, count: 1, sum: { amount: "40.00" } },
      { key: { region: null }, count: 2, sum: { amount: "500.00" } },
    ])
    expect(
      groups.map(({ key, count, sum }) => [key.region, count, sum!.amount])
    ).toEqual(
      [SHOWN, HIDDEN, null].map((region) => {
        const rows = page.filter((r) => r.region === region)
        const total = rows.reduce((n, r) => n + Number(r.amount), 0)
        return [region, rows.length, amountOf(total)]
      })
    )
    expect(
      await rt.read(as("full"), { register: REGION_RATES, source, count: true })
    ).toEqual({ count: 5 })
  })

  // Мутації: `executeGrants` без відкликання `PUBLIC`; гість серед читачів
  // кожної функції.
  it("readers of the register execute the function; PUBLIC and a role without read do not", async () => {
    const functions = [
      "public.region_rates_slice_last(timestamptz)",
      "public.house_rate_slice_last(timestamptz)",
    ]
    const { rows } = await env.owner.query<{
      role: string
      allowed: boolean[]
    }>(
      `SELECT r AS role, array_agg(has_function_privilege(r, f::regprocedure, 'EXECUTE') ORDER BY n) AS allowed
         FROM unnest($1::text[]) r, unnest($2::text[]) WITH ORDINALITY AS u(f, n)
        GROUP BY r`,
      [
        [
          PROVIDER_API_ROLES.user,
          PLATFORM_ROLES.command,
          PROVIDER_API_ROLES.anonymous,
          "public",
        ],
        functions,
      ]
    )
    expect(
      Object.fromEntries(rows.map(({ role, allowed }) => [role, allowed]))
    ).toEqual({
      [PROVIDER_API_ROLES.user]: [true, true],
      [PLATFORM_ROLES.command]: [true, true],
      // `HouseRate` відкритий гостям (`publicRead`), `RegionRates` — ні.
      [PROVIDER_API_ROLES.anonymous!]: [false, true],
      public: [false, false],
    })
    const read = (register: MetadataRef) =>
      rt.read(guest(true), {
        register,
        source: { virtualTable: "sliceLast" },
        limit: 10,
      })
    expect(await read(HOUSE_RATE)).toEqual({
      rows: [{ period: day(3), amount: "3.00" }],
    })
    expect(await commandRefusal(read(REGION_RATES))).toEqual({
      code: "command.forbidden",
      reason: "rls",
      object: REGION_RATES,
    })
  })
})
