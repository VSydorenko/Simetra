import { randomUUID } from "node:crypto"
import type pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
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
 * виміром, регістри-одинаки. DB, бо видимість рядків вирішують політики
 * таблиці регістра, а місце `NULL` у порядку — Postgres. Засів один на файл і
 * кейси його не змінюють: очікування — літерали з нього.
 */

const NOTES = { kind: "InformationRegister", name: "RegionNotes" } as const
const ORG_BANNER = { kind: "InformationRegister", name: "OrgBanner" } as const
const GLOBAL_BANNER = {
  kind: "InformationRegister",
  name: "GlobalBanner",
} as const

const OPEN_HOURS = { kind: "InformationRegister", name: "OpenHours" } as const

const RECORDS_READER_ID = uuid(9985)
const GLOBAL_BANNER_READER_ID = uuid(9986)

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
            ["InformationRegister", "OrgBanner"]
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
      guestLayer()
    ),
  async (owner) => {
    const full = await seedRuntimeActor(owner, [
      RECORDS_READER_ID,
      REPORT_WRITER_ID,
    ])
    const narrow = await seedMember(
      owner,
      [full.org],
      [REGION_WRITER_ID, REPORT_WRITER_ID]
    )
    const foreign = await seedRuntimeActor(owner, [
      RECORDS_READER_ID,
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
