import { randomUUID } from "node:crypto"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  channelTopic,
  type HookContext,
  type ObjectModule,
  type Operation,
} from "simetra/model"
import { fromPgPool, type CommandRuntime } from "simetra/server"
import { ORG_KIND_ID } from "../../../simetra/test/support"
import {
  heldPostingFiles,
  postingRuntimeFiles,
} from "./posting-runtime.support"
import {
  BLIND_WRITER,
  INDEXATION,
  INDEXER,
  LABELS,
  NEWEST,
  NOTICE,
  NOTICE_WRITER,
  PRICES,
  REGION_NARROW,
  REGION_PRICES,
  REGION_WRITER,
  TARIFF,
  WRITER,
  document,
  indexationLayer,
  indexationSql,
  pricesLayer,
  type Kind,
} from "./register-recorder.support"
import {
  commandRefusal,
  seedMember,
  seedRuntimeActor,
  seedUnderMaintenance,
  sessionOf,
} from "./support/db"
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

const target = heldPostingFiles(async () =>
  (await postingRuntimeFiles(pricesLayer(), indexationLayer())).set(
    ...indexationSql()
  )
)
let url = ""
const login = heldLogin(() => url, "register_recorder")
let env: Env
let commands: CommandRuntime
let user = ""

beforeAll(async () => {
  const opened = await target.open()
  url = opened.url
  env = { ...opened, ...(await login.open()) }
  user = (await seedMember(env.owner, [env.users.org!], [WRITER, INDEXER])).user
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

/** Правка проведеного документа: клієнт зберігає й проводить одним пакетом. */
async function repost(
  name: Kind | typeof INDEXATION,
  id: string,
  values: object
) {
  const object = { kind: "Document" as const, name }
  const { rows } = await env.owner.query<{ version: number }>(
    `SELECT version::int AS version FROM public.${name.toLowerCase()} WHERE id = $1`,
    [id]
  )
  const expectedVersion = rows[0]!.version
  await run(
    { action: "update", object, id, values, expectedVersion },
    { action: "post", object, id }
  )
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
const LATER = "2026-03-09T08:00:00.000Z"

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

it("one document with the same key twice is refused by the register and its fields, also without the right to read it", async () => {
  const taken = {
    code: "command.constraint",
    reason: "register.record-key-taken",
    object: PRICES,
    attributes: ["org", "item", "period", "recorder"],
  }
  expect(await commandRefusal(posted("Quote", MOMENT, 6, 6))).toMatchObject(
    taken
  )
  const reader = user
  user = (await seedMember(env.owner, [env.users.org!], [BLIND_WRITER])).user
  try {
    expect(await commandRefusal(posted("Quote", MOMENT, 6, 6))).toMatchObject(
      taken
    )
  } finally {
    user = reader
  }
  expect(await slice(6, null)).toEqual([])
  // `Newest` не читає жодна роль, а назвати його ключ каталог усе одно має чим
  expect(
    env.catalog.registers!.find((r) => r.name === NEWEST.name)?.constraints
  ).toContainEqual(
    expect.objectContaining({
      kind: "unique",
      columns: ["period", "recorder_type", "recorder_id"],
    })
  )
})

it("every event reads the price without its own document, whatever date the document had", async () => {
  const item = 8
  const first = await posted("Quote", EARLIER, item)
  const seen: Record<string, number[][]> = {}
  // Момент пізніший за всі записи: власний старий відсіває не кортеж
  const read = async (
    event: string,
    { ctx }: { ctx: Pick<HookContext, "read" | "id"> }
  ) => {
    const { rows } = await ctx.read({
      register: PRICES,
      source: {
        virtualTable: "sliceLast",
        at: LATER,
        recorder: { object: document("Quote"), id: ctx.id },
      },
      where: { attribute: "item", op: "eq", value: item },
      limit: 10,
    })
    ;(seen[event] ??= []).push(rows.map((r) => r.amount as number))
  }
  const module: ObjectModule<object> = {
    async beforeWrite(args) {
      await read("beforeWrite", args)
      return args.draft
    },
    onWrite: (args) => read("onWrite", args),
    posting: (args) => read("posting", args),
  }
  const plain = commands
  commands = await runtime(env, fromPgPool(env.direct), {
    objectModules: { "Document.Quote": module },
  })
  try {
    const second = await posted("Quote", MOMENT, item)
    await repost("Quote", second.id, { amount: ++amounts })
    await repost("Quote", second.id, { date: LATER })
  } finally {
    commands = plain
  }
  const before = [[first.amount], [first.amount], [first.amount]]
  expect(seen).toEqual({
    beforeWrite: before,
    onWrite: before,
    posting: before,
  })
})

it("a movement query reads the price before its document: a new date does not index its own record; a refusal brings the record back", async () => {
  const item = 9
  const { amount } = await posted("Quote", EARLIER, item)
  const id = randomUUID()
  const object = { kind: "Document", name: INDEXATION }
  await run(
    {
      action: "create",
      object,
      id,
      values: { org: env.users.org, date: MOMENT, item, percent: 100 },
    },
    { action: "post", object, id }
  )
  expect(await slice(item, null)).toEqual([2 * amount])
  await repost(INDEXATION, id, { date: LATER })
  expect(await slice(item, null)).toEqual([2 * amount])
  expect(await slice(item, MOMENT)).toEqual([amount])
  // Запис іншого документа між старою й новою датою — чинний
  const between = await posted("Quote", "2026-03-07T08:00:00Z", item)
  await repost(INDEXATION, id, { percent: 100 })
  expect(await slice(item, null)).toEqual([2 * between.amount])

  const plain = commands
  commands = await runtime(env, fromPgPool(env.direct), {
    objectModules: {
      "Document.Indexation": {
        posting: () => Promise.reject(new Error("refused")),
      },
    },
  })
  try {
    await commandRefusal(
      repost(INDEXATION, id, { date: "2026-03-20T08:00:00Z", percent: 300 })
    )
  } finally {
    commands = plain
  }
  expect(await slice(item, LATER)).toEqual([2 * between.amount])
  expect(await slice(item, null)).toEqual([2 * between.amount])
})

describe("a subordinate register under the rights of the reader", () => {
  const SOURCES = ["movements", { virtualTable: "sliceLast" }]
  let narrow: { user: string; members: string[] }
  let writer = ""
  let shown = ""
  let hidden = ""

  const region = async (org: string) => {
    const id = randomUUID()
    await env.owner.query(
      "INSERT INTO public.region (id, org_id) VALUES ($1, $2)",
      [id, org]
    )
    return id
  }
  const channelIn = (scope: string) =>
    channelTopic({
      kind: "changes",
      scopeKindId: ORG_KIND_ID,
      scope,
      object: env.catalog.registers!.find((r) => r.name === REGION_PRICES.name)!
        .id,
    })
  const tariff = async (
    region: string,
    amount: number,
    by = { user: writer, org: env.users.org! }
  ) => {
    const id = randomUUID()
    await commands.run(sessionOf(by.user), [
      {
        action: "create",
        object: document(TARIFF),
        id,
        values: { org: by.org, date: MOMENT, region, amount },
      },
      { action: "post", object: document(TARIFF), id },
    ] as Operation[])
    return id
  }
  /** Значення рухів і зрізу, які дістає користувач. */
  const read = (user: string, scope?: string) =>
    Promise.all(
      SOURCES.map(async (source) => {
        const { rows } = (await commands.read(sessionOf(user), {
          register: REGION_PRICES,
          source,
          ...(scope === undefined
            ? {}
            : { where: { attribute: "org", op: "eq", value: scope } }),
          limit: 10,
        } as never)) as unknown as { rows: { amount: number }[] }
        return rows.map((r) => r.amount).sort()
      })
    )

  beforeAll(async () => {
    const org = env.users.org!
    writer = (await seedMember(env.owner, [org], [REGION_WRITER])).user
    narrow = await seedMember(env.owner, [org], [REGION_NARROW])
    shown = await region(org)
    hidden = await region(org)
    await seedUnderMaintenance(env.owner, async () => {
      await env.owner.query(
        "INSERT INTO public.member_region (org_id, member_id, region_id) VALUES ($1, $2, $3)",
        [org, narrow.members[0], shown]
      )
    })
    await tariff(shown, 1)
    await tariff(hidden, 2)
  })

  // Мутація: вимкнути RLS на `region_prices`.
  it("the movements and the slice hold only the value of the reader's dimension and scope", async () => {
    expect(await read(writer)).toEqual([
      [1, 2],
      [1, 2],
    ])
    expect(await read(narrow.user)).toEqual([[1], [1]])
    const foreign = await seedRuntimeActor(env.owner, [REGION_WRITER])
    expect(await read(foreign.user)).toEqual([[], []])
  })

  it("a right taken away closes both sources", async () => {
    const org = env.users.org!
    const { user, members } = await seedMember(
      env.owner,
      [org],
      [REGION_WRITER]
    )
    expect(await read(user)).toEqual([
      [1, 2],
      [1, 2],
    ])
    await seedUnderMaintenance(env.owner, async () => {
      await env.owner.query(
        "DELETE FROM public.org_role_assignments WHERE subject = $1",
        [members[0]]
      )
    })
    expect(await read(user)).toEqual([[], []])
  })

  // Оракул каналу проти RLS: рядки рухів і підписка — та сама відповідь.
  // Мутація: оракул без умови права чи без скоупу.
  it("the channel of a scope is open exactly to those who see its movements", async () => {
    const org = env.users.org!
    const other = await seedRuntimeActor(env.owner, [REGION_WRITER])
    const bare = await seedMember(env.owner, [org], [])
    const revoked = await seedMember(env.owner, [org], [REGION_WRITER])
    const answer = async (user: string, scope: string) => {
      const [movements] = await read(user, scope)
      const { channels } = await commands.authorizeChannels(sessionOf(user), [
        channelIn(scope),
      ])
      return { sees: movements!.length > 0, subscribes: channels.length > 0 }
    }
    const open = { sees: true, subscribes: true }
    const closed = { sees: false, subscribes: false }
    expect(await answer(revoked.user, org)).toEqual(open)
    await seedUnderMaintenance(env.owner, async () => {
      await env.owner.query(
        "DELETE FROM public.org_role_assignments WHERE subject = $1",
        [revoked.members[0]]
      )
    })
    // Рух у чужому скоупі: «не бачить» там — не порожня таблиця
    await tariff(await region(other.org), 7, other)
    const actors = {
      reader: writer,
      "reader by dimension": narrow.user,
      "member without a right": bare.user,
      "right taken away": revoked.user,
      "reader of the other scope": other.user,
    }
    const own: Record<string, object> = {}
    const foreign: Record<string, object> = {}
    for (const [name, user] of Object.entries(actors)) {
      own[name] = await answer(user, org)
      foreign[name] = await answer(user, other.org)
    }
    expect(own).toEqual({
      reader: open,
      "reader by dimension": open,
      "member without a right": closed,
      "right taken away": closed,
      "reader of the other scope": closed,
    })
    expect(foreign).toEqual({
      reader: closed,
      "reader by dimension": closed,
      "member without a right": closed,
      "right taken away": closed,
      "reader of the other scope": open,
    })
  })

  it("posting and its undo signal the channel", async () => {
    const channel = channelIn(env.users.org!)
    const sent = async () =>
      (
        await env.owner.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM simetra.signal_outbox WHERE payload ->> 'channel' = $1",
          [channel]
        )
      ).rows[0]!.n
    const start = await sent()
    const id = await tariff(shown, 3)
    const afterPost = await sent()
    expect(afterPost).toBeGreaterThan(start)
    const { rows } = await env.owner.query<{ version: number }>(
      "SELECT version::int AS version FROM public.tariff WHERE id = $1",
      [id]
    )
    await commands.run(sessionOf(writer), [
      {
        action: "unpost",
        object: document(TARIFF),
        id,
        expectedVersion: rows[0]!.version,
      },
    ] as Operation[])
    expect(await sent()).toBeGreaterThan(afterPost)
  })
})
