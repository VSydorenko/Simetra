import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { MetadataRef, Operation } from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import {
  ROLE_FILE,
  grant,
  role,
  type Layer,
} from "../../../simetra/src/compiler/__tests__/fixtures/rights"
import { uuid } from "../../../simetra/src/compiler/__tests__/helpers"
import { heldPostingTarget } from "./posting-runtime.support"
import { commandRefusal, seedMember, sessionOf } from "./support/db"
import {
  heldLogin,
  runtime,
  seedGlobal,
  type Env,
} from "./tenant-creation.support"

/**
 * Період «за реєстратором» (`docs/architecture/registers.md`): кілька документів
 * одного моменту мають кожен свій запис, зріз бере останній за кортежем
 * `(period, recorder_type, recorder_id)`, а межа «до себе» — той самий кортеж.
 * DB, бо порядок кортежу, `UNIQUE` і межу виконує Postgres.
 */

const PRICES: MetadataRef = { kind: "InformationRegister", name: "Prices" }
const NEWEST: MetadataRef = { kind: "InformationRegister", name: "Newest" }
/**
 * Документи й мітки їхніх видів. За `"C"` велика літера раніша за малу, за
 * мовою бази — навпаки, тож порядок міток відрізняє одну колляцію від іншої.
 */
const LABELS = { Quote: "quote", Recall: "Recall" } as const
type Kind = keyof typeof LABELS
const KINDS = Object.keys(LABELS) as Kind[]
/** Нескоуплений документ нескоупленого регістра: скоупи мусять збігатися. */
const NOTICE = "Notice"
const document = (name: Kind | typeof NOTICE): MetadataRef => ({
  kind: "Document",
  name,
})
const WRITER = uuid(99401)
const NOTICE_WRITER = uuid(99402)
const ACTIONS = ["read", "create", "update", "post", "unpost"]

const field = (n: number, name: string) => ({
  id: uuid(n),
  name,
  physicalName: name,
  type: "Integer",
})

const layer = (): Layer => {
  const register = (
    n: number,
    { name }: MetadataRef,
    table: string,
    rest: object
  ) => ({
    [`information-registers/${name}/${name}.meta.json`]: {
      id: uuid(n),
      kind: "InformationRegister",
      name,
      physicalName: table,
      kindLabel: table,
      periodicity: "Recorder",
      writeMode: "RecorderSubordinate",
      resources: [field(n + 2, "amount")],
      ...rest,
    },
  })
  const recorder = (n: number, name: Kind) => ({
    [`documents/${name}/${name}.meta.json`]: {
      id: uuid(n),
      kind: "Document",
      name,
      physicalName: name.toLowerCase(),
      kindLabel: LABELS[name],
      scope: "org",
      numbering: { autonumber: false },
      attributes: [
        field(n + 1, "item"),
        field(n + 2, "other"),
        field(n + 3, "amount"),
      ],
      registerMovements: [PRICES],
      posting: {
        // Два рухи одного документа: однакові `item` і `other` — той самий ключ
        movements: ["item", "other"].map((source) => ({
          register: PRICES,
          source: "document",
          fields: { item: `doc.${source}`, amount: "doc.amount" },
        })),
      },
    },
  })
  return {
    ...register(99410, PRICES, "prices", {
      scope: "org",
      recorderTypes: KINDS.map(document),
      dimensions: [field(99411, "item")],
    }),
    // Без скоупу й вимірів: увесь регістр — один ключ
    ...register(99420, NEWEST, "newest", {
      scope: "none",
      recorderTypes: [document(NOTICE)],
    }),
    [`documents/${NOTICE}/${NOTICE}.meta.json`]: {
      id: uuid(99450),
      kind: "Document",
      name: NOTICE,
      physicalName: "notice",
      kindLabel: "notice",
      scope: "none",
      numbering: { autonumber: false },
      attributes: [field(99451, "amount")],
      registerMovements: [NEWEST],
      posting: {
        movements: [
          {
            register: NEWEST,
            source: "document",
            fields: { amount: "doc.amount" },
          },
        ],
      },
    },
    [ROLE_FILE("NoticeWriter")]: role(NOTICE_WRITER, "NoticeWriter", "global", {
      grants: [grant([document(NOTICE)], ACTIONS, "any")],
    }),
    ...recorder(99430, "Quote"),
    ...recorder(99440, "Recall"),
    [ROLE_FILE("PriceWriter")]: role(
      WRITER,
      "PriceWriter",
      { scopeKind: "org" },
      {
        grants: [
          grant(KINDS.map(document), ACTIONS, "any"),
          grant([PRICES], ["read"], "any"),
        ],
      }
    ),
  }
}

const target = heldPostingTarget(layer())
let url = ""
const login = heldLogin(() => url, "register_recorder")
let env: Env
let commands: CommandRuntime
let user = ""

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  user = (await seedMember(env.owner, [env.users.org!], [WRITER])).user
  commands = await runtime(env, fromPgPool(env.direct), { objectModules: {} })
}, 120_000)
afterAll(async () => {
  try {
    await login.close()
  } finally {
    await target.close()
  }
}, 60_000)

interface Doc {
  kind: Kind
  id: string
  at: string
  amount: number
}

let amounts = 0
const run = (...operations: object[]) =>
  commands.run(sessionOf(user), operations as Operation[])
/** Дія над наявним документом: команда вимагає його версії. */
async function act(action: "post" | "unpost", { kind, id }: Doc) {
  const { rows } = await env.owner.query<{ version: number }>(
    `SELECT version FROM public.${kind.toLowerCase()} WHERE id = $1`,
    [id]
  )
  await run({
    action,
    object: document(kind),
    id,
    expectedVersion: Number(rows[0]!.version),
  })
}

/** Проведений документ; значення ресурсу в кожного своє, тож ним і впізнаємо. */
async function posted(
  kind: Kind,
  at: string,
  item: number,
  other = -item
): Promise<Doc> {
  const doc = { kind, id: randomUUID(), at, amount: ++amounts }
  await run(
    {
      action: "create",
      object: document(kind),
      id: doc.id,
      values: {
        org: env.users.org,
        date: at,
        item,
        other,
        amount: doc.amount,
      },
    },
    { action: "post", object: document(kind), id: doc.id }
  )
  return doc
}

/** Порядок спеки: момент, мітка виду побайтно, id. */
const byMoment = (a: Doc, b: Doc) =>
  Date.parse(a.at) - Date.parse(b.at) ||
  Buffer.compare(Buffer.from(LABELS[a.kind]), Buffer.from(LABELS[b.kind])) ||
  Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))

/** Значення зрізу за `item`; `bound` — документ-межа на його момент. */
async function slice(
  item: number,
  at: string | null,
  bound?: { kind?: Kind; id?: string; inclusive?: boolean | null }
): Promise<number[]> {
  const { rows } = await env.owner.query<{ amount: number }>(
    `SELECT s.amount FROM public.prices_slice_last($1, $2, $3, $4) s WHERE s.item = $5`,
    [
      at,
      bound?.kind === undefined ? null : LABELS[bound.kind],
      bound?.id ?? null,
      bound?.inclusive === undefined ? false : bound.inclusive,
      item,
    ]
  )
  return rows.map((r) => r.amount)
}

const MOMENT = "2026-03-05T10:00:07.900Z"
const EARLIER = "2026-03-05T10:00:07.899Z"

describe("documents of one moment", () => {
  it("keep one record each; the slice and the bound follow the kind label byte by byte, then the id", async () => {
    const item = 1
    const docs = [
      await posted("Quote", MOMENT, item),
      await posted("Recall", MOMENT, item),
      await posted("Quote", MOMENT, item),
      await posted("Recall", MOMENT, item),
      await posted("Quote", EARLIER, item),
    ].sort(byMoment)
    // Перевірка сама: порядок міток за мовою бази тут справді інший
    expect(docs.map((d) => d.kind)).toEqual([
      "Quote",
      "Recall",
      "Recall",
      "Quote",
      "Quote",
    ])
    const last = docs.at(-1)!
    expect(await slice(item, null)).toEqual([last.amount])
    expect(await slice(item, MOMENT)).toEqual([last.amount])
    expect(await slice(item, EARLIER)).toEqual([docs[0]!.amount])
    for (const [i, doc] of docs.entries()) {
      const before = docs.slice(0, i).at(-1)
      const own = { kind: doc.kind, id: doc.id }
      const until = before === undefined ? [] : [before.amount]
      expect(await slice(item, doc.at, own), `before ${i}`).toEqual(until)
      // Порожній `p_inclusive` — «без самого документа», а не порожній зріз
      expect(await slice(item, doc.at, { ...own, inclusive: null })).toEqual(
        until
      )
      expect(await slice(item, doc.at, { ...own, inclusive: true })).toEqual([
        doc.amount,
      ])
    }
    // Неповна пара — межі за документом немає, а момент лишається
    const { kind, id } = docs[1]!
    expect(await slice(item, MOMENT, { kind })).toEqual([last.amount])
    expect(await slice(item, MOMENT, { id })).toEqual([last.amount])
  })

  it("the read of the application takes the same bound and names the document of the record", async () => {
    const item = 7
    const [first, second] = [
      await posted("Quote", MOMENT, item),
      await posted("Recall", MOMENT, item),
    ].sort(byMoment) as [Doc, Doc]
    const read = async (source: object) => {
      const { rows } = (await commands.read(sessionOf(user), {
        register: PRICES,
        source: { virtualTable: "sliceLast", at: MOMENT, ...source },
        where: { attribute: "item", op: "eq", value: item },
        limit: 10,
      } as never)) as unknown as {
        rows: { amount: number; recorder: { id: string } }[]
      }
      return rows.map((r) => [r.amount, r.recorder.id])
    }
    const recorder = { object: document(second.kind), id: second.id }
    expect(await read({})).toEqual([[second.amount, second.id]])
    expect(await read({ recorder })).toEqual([[first.amount, first.id]])
    expect(await read({ recorder, inclusive: true })).toEqual([
      [second.amount, second.id],
    ])
    // Документ, що в цей регістр не пише, межею бути не може
    expect(
      await commandRefusal(
        read({ recorder: { ...recorder, object: document(NOTICE) } })
      )
    ).toMatchObject({
      code: "command.invalid",
      path: "source.recorder.object",
    })
  })

  it("an unposted document gives back the previous price, also at the same moment", async () => {
    const item = 2
    const docs = [
      await posted("Quote", EARLIER, item),
      await posted("Quote", MOMENT, item),
      await posted("Recall", MOMENT, item),
    ].sort(byMoment)
    while (docs.length > 0) {
      expect(await slice(item, null)).toEqual([docs.at(-1)!.amount])
      await act("unpost", docs.pop()!)
    }
    expect(await slice(item, null)).toEqual([])
  })

  it("a document posted again behind the others does not become the last", async () => {
    const item = 3
    const first = await posted("Quote", EARLIER, item)
    const second = await posted("Quote", MOMENT, item)
    await act("unpost", first)
    await act("post", first)
    expect(await slice(item, null)).toEqual([second.amount])
    expect(await slice(item, MOMENT, second)).toEqual([first.amount])
  })
})

it("an inactive movement is not in the slice", async () => {
  const item = 4
  const first = await posted("Quote", EARLIER, item)
  const second = await posted("Quote", MOMENT, item)
  const inactive = async (active: boolean) =>
    env.owner.query(
      "UPDATE public.prices SET active = $1 WHERE recorder_id = $2",
      [active, second.id]
    )
  await inactive(false)
  expect(await slice(item, null)).toEqual([first.amount])
  await inactive(true)
  expect(await slice(item, null)).toEqual([second.amount])
})

it("a register without a scope and dimensions: one last record in the full order", async () => {
  const { notice } = await seedGlobal(env.owner, { notice: NOTICE_WRITER })
  const docs: { id: string; amount: number }[] = []
  for (const amount of [1, 2, 3]) {
    const id = randomUUID()
    await commands.run(sessionOf(notice!), [
      {
        action: "create",
        object: document(NOTICE),
        id,
        values: { date: MOMENT, amount },
      },
      { action: "post", object: document(NOTICE), id },
    ] as Operation[])
    docs.push({ id, amount })
  }
  docs.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)))
  const newest = async (id: string | null) => {
    const { rows } = await env.owner.query<{ amount: number }>(
      "SELECT s.amount FROM public.newest_slice_last($1, 'notice', $2) s",
      [MOMENT, id]
    )
    return rows.map((r) => r.amount)
  }
  expect(await newest(null)).toEqual([docs[2]!.amount])
  expect(await newest(docs[2]!.id)).toEqual([docs[1]!.amount])
  expect(await newest(docs[0]!.id)).toEqual([])
})

it("one document with the same key twice is refused by the register and its fields", async () => {
  const error = await commandRefusal(posted("Quote", MOMENT, 6, 6))
  expect(error).toMatchObject({
    code: "command.constraint",
    reason: "register.record-key-taken",
    object: PRICES,
    attributes: ["org", "item", "period", "recorder"],
  })
  expect(await slice(6, null)).toEqual([])
})
